#!/usr/bin/env node
/**
 * Deterministic 10x-scale synthetic benchmark and SQLite query-plan profiler
 * for `history.sqlite`.
 *
 * Strictly sandboxed: always creates a fresh directory via
 * `mkdtempSync(join(tmpdir(), "seorak-scale-"))` and deletes it in `finally`.
 * Never reads or writes `~/.seorak` or any live collector state.
 *
 * Exports `seedSyntheticLocalHistory`, `buildQueryBenchmarks`, and
 * `runScaleBenchmark` for reuse by fast unit tests.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings \
 *     packages/collector/scripts/bench-local-history-scale.mjs \
 *     [--sessions 10500] [--events-per-session 48] [--seed 20261215] [--iters 7]
 *     [--load-snapshots-per-hour 30] [--json]
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parseSessionEvent } from "@seorak/types/event-validation";
import {
  listLocalSessionPage,
  localHistoryCounts,
  openLocalHistory,
  replayLocalSession,
} from "../src/local-store.ts";
import {
  buildLocalDeveloperModelOn,
  buildLocalLive,
  buildLocalOverviewOn,
  buildLocalReplayOnDatabase,
  buildLocalScoreboardFoldOn,
  buildLocalSessionOutcomeOnDatabase,
  buildLocalSessionPage,
} from "../src/local-projection.ts";
import {
  queryLocalPrivatePreflight,
  queryLocalPrivateUsageLimits,
  queryLocalPrivateVerifyRun,
} from "../src/local-private-queries.ts";
import { currentToolFor, filesInPlayFor } from "../src/local-projection/live.ts";
import { resolveLocalSurvivalSessionAgents } from "../src/local-projection/overview-rollups.ts";
import { measuredSessionIdsOn, startDeclarationsReader } from "../src/local-projection/shared.ts";
import {
  readFileOverlapsOn,
  readIntegrityCountsOn,
  readNewestMachineLoadOn,
} from "../src/local-readings/preflight-parts.ts";
import { readUsageLimitsOn } from "../src/local-readings/quota.ts";
import { readScoreboardRowsOn } from "../src/local-readings/scoreboard.ts";
import { detectActiveContention } from "../src/integrity/contention.ts";
import {
  ensureLocalIntegrationSessionRefIn,
  listLocalIntegrationProjectRepositories,
  listLocalIntegrationSessionPage,
  localIntegrationObservedWindowIn,
  readLocalDeclaredCapabilitiesIn,
  readLocalIntegrationSessionIn,
} from "../src/local-integration-store.ts";
import { openHistorySessions } from "../src/resources/sessions.ts";
import { localHistoryDatabasePath } from "../src/paths.ts";
import { usageReading } from "../src/usage-counting.ts";

export const DEFAULT_BENCH_SEED = 20261215;
export const DEFAULT_NOW_MS = Date.parse("2026-12-15T18:00:00.000Z");
/** One re-send every two minutes, as builds before the once-an-hour row stored them. */
const DEFAULT_BENCH_LOAD_SNAPSHOTS_PER_HOUR = 30;
const DAY_MS = 24 * 60 * 60 * 1_000;
const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;

const AGENTS = ["claude-code", "codex", "cursor", "gemini-cli", "antigravity"];
const MODELS = {
  "claude-code": "claude-sonnet-4-5",
  codex: "gpt-5-codex",
  cursor: "claude-sonnet-4-5",
  "gemini-cli": "gemini-2.5-pro",
  antigravity: "gemini-2.5-pro",
};
const TOOL_NAMES = ["Read", "Edit", "Bash", "Grep", "Glob", "Write", "MultiEdit", "Task"];
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit"]);
const FILE_CATEGORIES = ["source", "test", "config", "docs"];
const END_REASONS = ["clear", "logout", "prompt_input_exit", "other"];
const LAUNCHERS = ["terminal", "vscode", "cursor-ide", "tmux", "zed"];

/** Deterministic 32-bit PRNG (mulberry32). */
function createRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deterministicHex64(label) {
  return createHash("sha256").update(label, "utf8").digest("hex");
}

function isoAt(ms) {
  return new Date(ms).toISOString();
}

function hourBucket(iso) {
  return iso.slice(0, 13);
}

function median(sorted) {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

/**
 * What a busy machine puts in the `snapshot`-th of `perHour` re-sends of one
 * hour's `machine.load` row. Every figure only grows towards the hour's last
 * snapshot, because each re-send restates the whole hour so far. The core-seconds
 * carry fractions, as measured ones do, so a changed order of summation shows.
 */
function busyLoadFields({ repos, hour, bucketMs, snapshot, perHour }) {
  const elapsed = (snapshot + 1) / perHour;
  const saturatedSeconds = hour % 8 === 0 ? Math.floor(300 * elapsed) : 0;
  const share = (weight) => Number((weight * elapsed).toFixed(6));
  const projects = Array.from({ length: 4 }, (_, p) => repos[(hour + p * 3) % repos.length]);
  return {
    observedSeconds: Math.floor(3_600 * elapsed),
    saturatedSeconds,
    peakLoad1m: saturatedSeconds === 0 ? 8.2 : 21.5,
    unattributedCoreSeconds: share(120.731),
    byProject: projects.map((repo, p) => ({
      repoId: repo.repoId,
      repoLabel: repo.repoLabel,
      loggedCoreSeconds: share(911.137 / (p + 1)),
      unloggedCoreSeconds: share(143.391 / (p + 1)),
      peakCores: Number((6.4 / (p + 1)).toFixed(6)),
      peakMemoryBytes: 268_435_456 * (4 - p),
      saturatedSeconds,
    })),
    byAgent: ["claude-code", "codex"].map((agent, a) => ({
      agent,
      coreSeconds: share(1_013.219 / (a + 1)),
      peakCores: Number((5.1 / (a + 1)).toFixed(6)),
    })),
    saturationWindows:
      saturatedSeconds === 0
        ? []
        : [
            {
              startedAt: isoAt(bucketMs),
              endedAt: isoAt(bucketMs + saturatedSeconds * 1_000),
              durationSeconds: saturatedSeconds,
              peakLoad1m: 21.5,
              avgLoad1m: 17.25,
              peakSwapBytes: 1_048_576 * 64,
              repoIds: projects.map((repo) => repo.repoId).sort(),
              agents: ["claude-code"],
            },
          ],
  };
}

/**
 * Seed a deterministic synthetic `history.sqlite` directly into `database`.
 *
 * At default 10x scale (`sessions: 10500`, `eventsPerSession: 48`), this writes
 * 10,500+ `local_session` rows and 520,000+ `local_event` rows with realistic
 * swarm trees, overlapping active file edits, deltas, line-survival sweeps,
 * integrity receipts, Codex cumulative token carriers (including window-straddling
 * and zero-call carriers), machine load/command samples, and provider quota rows.
 *
 * `loadSnapshotsPerHour` is how many times each hour's `machine.load` row is
 * sent. The default of 1 writes one sparse row an hour. Anything higher writes
 * the re-sends an older observer made, which stay in a history and which a
 * window fold has to read past, with the per-project and per-agent slices a busy
 * machine has.
 */
export function seedSyntheticLocalHistory(database, options = {}) {
  const seed = options.seed ?? DEFAULT_BENCH_SEED;
  const sessionCount = options.sessions ?? 10_500;
  const eventsPerSession = options.eventsPerSession ?? 48;
  const repoCount = options.repos ?? 20;
  const nowMs = options.nowMs ?? DEFAULT_NOW_MS;
  const spanDays = options.spanDays ?? 120;
  const verifySample = options.verifySample ?? false;
  const loadSnapshotsPerHour = options.loadSnapshotsPerHour ?? 1;
  const rng = createRng(seed);

  const repos = Array.from({ length: repoCount }, (_, idx) => ({
    repoId: deterministicHex64(`repo:${seed}:${idx}`),
    repoLabel: `repo-${String(idx).padStart(2, "0")}`,
    githubRepository: `acme/repo-${String(idx).padStart(2, "0")}`,
    files: Array.from({ length: 40 }, (_, f) => ({
      fileId: deterministicHex64(`file:${seed}:${idx}:${f}`),
      dirId: deterministicHex64(`dir:${seed}:${idx}:${Math.floor(f / 5)}`),
      fileLabel: `module-${f}.ts`,
      dirLabel: `src-pkg-${Math.floor(f / 5)}`,
      fileCategory: FILE_CATEGORIES[f % FILE_CATEGORIES.length],
    })),
  }));

  const insertEventStmt = database.prepare(`
    INSERT INTO local_event (
      event_id, session_id, kind, at, payload_json, captured_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertSessionStmt = database.prepare(`
    INSERT INTO local_session (
      session_id, revision, started_at, last_event_at, ended_at,
      repo_id, repo_label, agent, awaiting_input, event_count,
      tool_call_count, errored_tool_call_count, prompt_count,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      cost_usd, cost_known, dirty, next_sync_at_ms,
      parent_session_id, root_session_id, depth
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertHourStmt = database.prepare(`
    INSERT OR IGNORE INTO local_hour (
      bucket, session_id, revision, agent, event_count, tool_call_count,
      errored_tool_call_count, prompt_count, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost_usd, cost_known, dirty
    ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)
  `);
  const insertTransitionStmt = database.prepare(`
    INSERT OR IGNORE INTO local_transition (
      event_id, session_id, at, transition, synced
    ) VALUES (?, ?, ?, ?, 1)
  `);
  const insertPidStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_pid (
      session_id, pid, process_started_at_ms, source, recorded_at
    ) VALUES (?, ?, ?, 'hook', ?)
  `);
  const insertTurnStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_turn (
      session_id, outcome, ended_at
    ) VALUES (?, ?, ?)
  `);
  const insertPromptStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_prompt (
      session_id, prompted_at
    ) VALUES (?, ?)
  `);
  const insertLauncherStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_launcher (
      session_id, launcher, recorded_at
    ) VALUES (?, ?, ?)
  `);
  const insertGhStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_github_repository (
      session_id, github_repository, recorded_at
    ) VALUES (?, ?, ?)
  `);
  const insertMachineStartStmt = database.prepare(`
    INSERT OR IGNORE INTO local_session_machine_start (
      session_id, started_into_full_machine, recorded_at
    ) VALUES (?, ?, ?)
  `);
  const insertMachineHourStmt = database.prepare(`
    INSERT OR IGNORE INTO local_machine_hour_state (
      bucket, state_json, dirty, updated_at
    ) VALUES (?, ?, 0, ?)
  `);

  let eventCounter = 0;
  const kindCounts = {};
  const verifiedKinds = new Set();

  function emitEvent(ev) {
    const json = JSON.stringify(ev);
    if (verifySample && !verifiedKinds.has(ev.kind)) {
      const parsed = parseSessionEvent(ev);
      if (parsed === null) {
        throw new Error(`Synthetic event failed schema validation for kind=${ev.kind}`);
      }
      verifiedKinds.add(ev.kind);
    }
    insertEventStmt.run(ev.eventId, ev.sessionId, ev.kind, ev.at, json, ev.at);
    eventCounter += 1;
    kindCounts[ev.kind] = (kindCounts[ev.kind] ?? 0) + 1;
  }

  const liveSessionCount = Math.max(8, Math.min(48, Math.floor(sessionCount * 0.004)));
  const straddlingCount = Math.max(4, Math.min(40, Math.floor(sessionCount * 0.004)));
  const nonDisplayableCount = Math.max(2, Math.min(20, Math.floor(sessionCount * 0.002)));
  const activeSwarmRootIds = [];
  const sampleSessionIds = {
    live: [],
    heavy: null,
    verify: null,
    straddling: [],
    repoScopedRepoId: repos[repos.length - 1].repoId,
    hotPids: [],
    samplePageSessionIds: [],
  };
  let heavyEventMax = -1;

  database.exec("BEGIN IMMEDIATE");
  try {
    // 1. Seed sessions and their per-session events.
    const recentRoots = [];
    for (let i = 0; i < sessionCount; i += 1) {
      const sessionId = `syn-ses-${String(i).padStart(6, "0")}`;
      const isLive = i >= sessionCount - liveSessionCount;
      const isStraddling = !isLive && i >= sessionCount - liveSessionCount - straddlingCount;
      const isZeroCallCarrier = !isLive && !isStraddling && i % 25 === 0;
      const isSwarmChild = i % 5 === 1 || i % 5 === 2;
      const isSwarmGrandchild = i % 10 === 3;

      // Skew repo distribution so rare repos (like repos[repoCount-1]) test selective repo_id scans.
      const repoIdx =
        i % 40 === 0
          ? repoCount - 1
          : Math.floor(rng() * (repoCount - 1));
      const repo = repos[repoIdx];
      const agent = isStraddling || isZeroCallCarrier
        ? "codex"
        : AGENTS[Math.floor(rng() * AGENTS.length)];
      const model = MODELS[agent];

      let startMs;
      let endMs;
      if (isLive) {
        startMs = nowMs - Math.floor((5 + rng() * 20) * MINUTE_MS);
        endMs = null;
      } else if (isStraddling) {
        // Starts before the 30d window and finishes inside it.
        startMs = nowMs - 30 * DAY_MS - Math.floor((1 + rng() * 12) * HOUR_MS);
        endMs = nowMs - 30 * DAY_MS + Math.floor((1 + rng() * 6) * HOUR_MS);
      } else {
        const ageMs = Math.floor(rng() * spanDays * DAY_MS);
        startMs = nowMs - ageMs - 20 * MINUTE_MS;
        endMs = startMs + Math.floor((2 + rng() * 18) * MINUTE_MS);
      }

      // Lineage (parent / root trees for swarm workloads).
      let parentSessionId = null;
      let rootSessionId = null;
      let depth = 0;
      if (isLive && activeSwarmRootIds.length > 0 && i % 3 !== 0) {
        const root = activeSwarmRootIds[i % activeSwarmRootIds.length];
        parentSessionId = root;
        rootSessionId = root;
        depth = 1;
      } else if (isLive) {
        activeSwarmRootIds.push(sessionId);
      } else if (isSwarmGrandchild && recentRoots.length > 0) {
        const pick = recentRoots[recentRoots.length - 1];
        parentSessionId = pick.childId ?? pick.rootId;
        rootSessionId = pick.rootId;
        depth = pick.childId ? 2 : 1;
      } else if (isSwarmChild && recentRoots.length > 0) {
        const pick = recentRoots[recentRoots.length - 1];
        parentSessionId = pick.rootId;
        rootSessionId = pick.rootId;
        depth = 1;
        pick.childId = sessionId;
      } else if (i % 5 === 0) {
        recentRoots.push({ rootId: sessionId, childId: null });
        if (recentRoots.length > 64) recentRoots.shift();
      }

      const startIso = isoAt(startMs);
      let lastEventMs = startMs;
      let sessionEventCount = 0;
      let toolCallCount = 0;
      let erroredCount = 0;
      let promptCount = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let costUsd = 0;

      // session.start
      emitEvent({
        kind: "session.start",
        eventId: `ev-${eventCounter}`,
        sessionId,
        at: startIso,
        repoId: repo.repoId,
        repoLabel: repo.repoLabel,
        agent,
        agentVersion: "1.0.0",
        githubRepository: repo.githubRepository,
        startedIntoFullMachine: i % 7 === 0,
        ...(parentSessionId !== null
          ? { parentSessionId, rootSessionId, depth }
          : {}),
      });
      sessionEventCount += 1;
      insertTransitionStmt.run(`ev-${eventCounter - 1}`, sessionId, startIso, "started");
      insertLauncherStmt.run(sessionId, LAUNCHERS[i % LAUNCHERS.length], startIso);
      insertGhStmt.run(sessionId, repo.githubRepository, startIso);
      insertMachineStartStmt.run(sessionId, i % 7 === 0 ? 1 : 0, startIso);

      const pid = 10_000 + (i % 50_000);
      insertPidStmt.run(sessionId, pid, startMs - 1000, startIso);
      if (isLive && sampleSessionIds.hotPids.length < 32) {
        sampleSessionIds.hotPids.push(pid);
      }

      // session.prompt
      const promptMs = startMs + 1_000;
      const promptIso = isoAt(promptMs);
      emitEvent({
        kind: "session.prompt",
        eventId: `ev-${eventCounter}`,
        sessionId,
        at: promptIso,
      });
      sessionEventCount += 1;
      promptCount += 1;
      insertPromptStmt.run(sessionId, promptIso);

      // tool.call burst
      const callsForSession = isZeroCallCarrier
        ? 0
        : isLive
          ? Math.max(12, Math.floor(eventsPerSession * 0.8))
          : Math.max(4, Math.floor(eventsPerSession * (0.55 + rng() * 0.75)));
      const stepMs =
        endMs !== null && callsForSession > 0
          ? Math.max(500, Math.floor((endMs - startMs - 5_000) / (callsForSession + 2)))
          : 4_000;

      for (let c = 0; c < callsForSession; c += 1) {
        const callMs = isLive
          ? Math.min(nowMs - 1_000, startMs + 2_000 + c * stepMs)
          : startMs + 2_000 + c * stepMs;
        if (callMs > lastEventMs) lastEventMs = callMs;
        const toolName = TOOL_NAMES[(i + c) % TOOL_NAMES.length];
        const isEdit = EDIT_TOOLS.has(toolName);
        // Active swarm sessions intentionally collide on the first 4 files of repo 0.
        const fileTarget = isLive
          ? repos[0].files[c % 4]
          : repo.files[(i + c) % repo.files.length];
        const inp = 800 + ((i + c) % 4) * 250;
        const out = 120 + (c % 5) * 40;
        const cr = 400 + (c % 3) * 100;
        const cw = 80;
        const callCost = 0.004;
        const errored = c % 17 === 16;

        emitEvent({
          kind: "tool.call",
          eventId: `ev-${eventCounter}`,
          sessionId,
          at: isoAt(callMs),
          toolName,
          inputTokens: inp,
          outputTokens: out,
          cacheReadTokens: cr,
          cacheWriteTokens: cw,
          costUsd: callCost,
          errored,
          models: [
            {
              model,
              inputTokens: inp,
              outputTokens: out,
              cacheReadTokens: cr,
              cacheWriteTokens: cw,
              costUsd: callCost,
            },
          ],
          ...(isEdit
            ? {
                linesAdded: 10 + (c % 15),
                linesRemoved: 2 + (c % 6),
                fileId: fileTarget.fileId,
                dirId: fileTarget.dirId,
                fileCategory: fileTarget.fileCategory,
                fileLabel: fileTarget.fileLabel,
                dirLabel: fileTarget.dirLabel,
                fileLanguage: "typescript",
              }
            : {}),
          ...(toolName === "Bash" && c % 4 === 0
            ? { verificationKind: "test", verificationPassed: !errored }
            : {}),
        });
        sessionEventCount += 1;
        toolCallCount += 1;
        if (errored) erroredCount += 1;
        inputTokens += inp;
        outputTokens += out;
        cacheReadTokens += cr;
        cacheWriteTokens += cw;
        costUsd += callCost;
      }

      // Codex cumulative session.tokens snapshots (including pre-window snapshot for straddling).
      if (agent === "codex" || isStraddling || isZeroCallCarrier) {
        if (isStraddling) {
          const preIso = isoAt(startMs + 60_000);
          emitEvent({
            kind: "session.tokens",
            eventId: `ev-${eventCounter}`,
            sessionId,
            at: preIso,
            models: [
              {
                model,
                inputTokens: 4_000,
                outputTokens: 600,
                cacheReadTokens: 1_000,
                cacheWriteTokens: 200,
              },
            ],
          });
          sessionEventCount += 1;
          sampleSessionIds.straddling.push(sessionId);
        }
        const tokIso = isoAt(Math.max(startMs + 90_000, lastEventMs));
        emitEvent({
          kind: "session.tokens",
          eventId: `ev-${eventCounter}`,
          sessionId,
          at: tokIso,
          models: [
            {
              model,
              inputTokens: Math.max(8_000, inputTokens),
              outputTokens: Math.max(1_200, outputTokens),
              cacheReadTokens: Math.max(2_000, cacheReadTokens),
              cacheWriteTokens: Math.max(400, cacheWriteTokens),
            },
          ],
        });
        sessionEventCount += 1;
        inputTokens = Math.max(8_000, inputTokens);
        outputTokens = Math.max(1_200, outputTokens);
        costUsd = Math.max(costUsd, 0.05);
      }

      // session.turn
      const turnIso = isoAt(Math.max(lastEventMs, startMs + 3_000));
      const turnOutcome = i % 9 === 0 ? "failed" : "completed";
      emitEvent({
        kind: "session.turn",
        eventId: `ev-${eventCounter}`,
        sessionId,
        at: turnIso,
        outcome: turnOutcome,
      });
      sessionEventCount += 1;
      insertTurnStmt.run(sessionId, turnOutcome, turnIso);

      // Ended sessions get session.delta, session.integrity, session.end, and periodic line survival.
      let endedIso = null;
      if (endMs !== null) {
        const finalMs = Math.max(endMs, lastEventMs + 1_000);
        lastEventMs = finalMs;
        endedIso = isoAt(finalMs);

        if (i % 2 === 0) {
          emitEvent({
            kind: "session.delta",
            eventId: `ev-${eventCounter}`,
            sessionId,
            at: isoAt(finalMs - 500),
            repoId: repo.repoId,
            repoLabel: repo.repoLabel,
            gitContext: "clean",
            startGitContext: "clean",
            commitsLanded: i % 3 === 0 ? 1 : 0,
            headMoved: i % 3 === 0,
            filesTouchedUncommitted: i % 3 === 0 ? 0 : 2,
            linesAddedUncommitted: i % 3 === 0 ? 0 : 24,
            linesDeletedUncommitted: i % 3 === 0 ? 0 : 6,
            generatedLinesExcludedUncommitted: 0,
          });
          sessionEventCount += 1;
        }

        if (i % 4 === 0) {
          emitEvent({
            kind: "session.integrity",
            eventId: `ev-${eventCounter}`,
            sessionId,
            at: isoAt(finalMs - 250),
            repoId: repo.repoId,
            repoLabel: repo.repoLabel,
            receipt: {
              status: i % 12 === 0 ? "stale_verification" : "clean",
              editCalls: Math.max(1, Math.floor(callsForSession / 3)),
              verifiedKinds: ["test"],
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
              },
            },
          });
          sessionEventCount += 1;
          if (sampleSessionIds.verify === null && nowMs - finalMs < 7 * DAY_MS) {
            sampleSessionIds.verify = sessionId;
          }
        }

        emitEvent({
          kind: "session.end",
          eventId: `ev-${eventCounter}`,
          sessionId,
          at: endedIso,
          reason: END_REASONS[i % END_REASONS.length],
        });
        sessionEventCount += 1;
        insertTransitionStmt.run(`ev-${eventCounter - 1}`, sessionId, endedIso, "completed");

        if (i % 10 === 0 && nowMs - finalMs > 4 * DAY_MS) {
          const rung = nowMs - finalMs > 31 * DAY_MS ? "30d" : nowMs - finalMs > 8 * DAY_MS ? "7d" : "3d";
          const checkMs = Math.min(nowMs - HOUR_MS, finalMs + 3 * DAY_MS);
          emitEvent({
            kind: "session.linesurvival",
            eventId: `ev-${eventCounter}`,
            sessionId,
            at: isoAt(checkMs),
            repoId: repo.repoId,
            repoLabel: repo.repoLabel,
            gitContext: "clean",
            rung,
            fate: i % 20 === 0 ? "retained" : "overwritten",
            commitsChecked: 2,
            linesAuthored: 40,
            linesSurviving: i % 20 === 0 ? 36 : 12,
          });
          sessionEventCount += 1;
        }
      }

      const lastIso = isoAt(lastEventMs);
      insertSessionStmt.run(
        sessionId,
        sessionEventCount,
        startIso,
        lastIso,
        endedIso,
        repo.repoId,
        repo.repoLabel,
        agent,
        isLive && i % 4 === 0 ? 1 : 0,
        sessionEventCount,
        toolCallCount,
        erroredCount,
        promptCount,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        Number(costUsd.toFixed(6)),
        1,
        0,
        0,
        parentSessionId,
        rootSessionId,
        depth,
      );
      insertHourStmt.run(
        hourBucket(startIso),
        sessionId,
        agent,
        sessionEventCount,
        toolCallCount,
        erroredCount,
        promptCount,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        Number(costUsd.toFixed(6)),
      );

      if (isLive) {
        sampleSessionIds.live.push(sessionId);
      }
      if (sampleSessionIds.samplePageSessionIds.length < 50 && !isLive && nowMs - lastEventMs < 7 * DAY_MS) {
        sampleSessionIds.samplePageSessionIds.push(sessionId);
      }
      if (sessionEventCount > heavyEventMax) {
        heavyEventMax = sessionEventCount;
        sampleSessionIds.heavy = sessionId;
      }
    }

    // 2. Non-displayable synthetic sessions (like daemon-momentum).
    for (let m = 0; m < nonDisplayableCount; m += 1) {
      const sid = `daemon-momentum-${m}`;
      const atIso = isoAt(nowMs - (m + 1) * HOUR_MS);
      insertSessionStmt.run(
        sid,
        1,
        atIso,
        atIso,
        null,
        "",
        "",
        "unknown",
        0,
        1,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        null,
        null,
        0,
      );
    }

    // 3. Machine load samples, machine commands, and provider quota snapshots.
    const machineHours = Math.min(spanDays * 24, Math.max(48, Math.floor(sessionCount * 0.25)));
    for (let h = 0; h < machineHours; h += 1) {
      const sampleMs = nowMs - h * HOUR_MS - 5 * MINUTE_MS;
      const bucketMs = Math.floor(sampleMs / HOUR_MS) * HOUR_MS;
      const sampleIso = isoAt(sampleMs);
      const bucketIso = isoAt(bucketMs);
      for (let snapshot = 0; snapshot < loadSnapshotsPerHour; snapshot += 1) {
        const loadIso =
          loadSnapshotsPerHour === 1
            ? sampleIso
            : isoAt(bucketMs + Math.floor(((snapshot + 1) * HOUR_MS) / loadSnapshotsPerHour) - 1_000);
        emitEvent({
          kind: "machine.load",
          eventId: `ev-${eventCounter}`,
          sessionId: "machine:syn-dev-1",
          at: loadIso,
          deviceId: "syn-dev-1",
          bucket: bucketIso,
          hardware: {
            chip: "Apple M3 Max",
            physicalCores: 14,
            logicalCores: 14,
            memoryBytes: 68_719_476_736,
            platform: "darwin",
            arch: "arm64",
          },
          latestLoad1m: 4.5 + (h % 6),
          latestSwapUsedBytes: 1_048_576 * (h % 128),
          observedSeconds: 3600,
          saturatedSeconds: h % 8 === 0 ? 300 : 0,
          peakLoad1m: 8.2,
          peakAt: loadIso,
          peakSwapBytes: 1_048_576 * 128,
          unattributedCoreSeconds: 120,
          byProject: [],
          byAgent: [],
          saturationWindows: [],
          ...(loadSnapshotsPerHour === 1
            ? {}
            : busyLoadFields({
                repos,
                hour: h,
                bucketMs,
                snapshot,
                perHour: loadSnapshotsPerHour,
              })),
        });
      }
      insertMachineHourStmt.run(
        hourBucket(bucketIso),
        JSON.stringify({ swapBytes: 1_048_576 * (h % 128) }),
        sampleIso,
      );
      if (h % 4 === 0) {
        emitEvent({
          kind: "machine.command",
          eventId: `ev-${eventCounter}`,
          sessionId: "machine:syn-dev-1",
          at: sampleIso,
          deviceId: "syn-dev-1",
          commandRunId: `cmd-${h}`,
          command: "vitest",
          startedAt: isoAt(sampleMs - 15_000),
          endedAt: sampleIso,
          durationSeconds: 15,
          avgCores: 4.2,
          peakCores: 7.5,
          peakMemoryBytes: 536_870_912,
          cpuCores: 14,
          load1mAtStart: 5.1,
          startedIntoFullMachine: false,
          ranDuringSaturation: false,
          repoId: repos[0].repoId,
          repoLabel: repos[0].repoLabel,
          joinedSessionId: null,
          agent: null,
        });
      }
      if (h % 3 === 0) {
        emitEvent({
          kind: "agent.quota",
          eventId: `ev-${eventCounter}`,
          sessionId: `quota:codex:${h}`,
          at: sampleIso,
          tool: "codex",
          windows: [
            {
              windowMinutes: 300,
              usedPercent: 18 + (h % 60),
              resetsAt: isoAt(sampleMs + 4 * HOUR_MS),
            },
            {
              windowMinutes: 10080,
              usedPercent: 32 + (h % 40),
              resetsAt: isoAt(sampleMs + 5 * DAY_MS),
            },
          ],
        });
      }
    }

    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Preserve seeding error.
    }
    throw error;
  }

  // Fallback guarantees for small test seeds.
  if (sampleSessionIds.verify === null) {
    sampleSessionIds.verify = `syn-ses-${String(0).padStart(6, "0")}`;
  }
  if (sampleSessionIds.samplePageSessionIds.length === 0) {
    sampleSessionIds.samplePageSessionIds.push(`syn-ses-${String(0).padStart(6, "0")}`);
  }

  return {
    seed,
    nowMs,
    sessions: sessionCount + nonDisplayableCount,
    displayableSessions: sessionCount,
    events: eventCounter,
    kindCounts,
    repos,
    samples: sampleSessionIds,
  };
}

/**
 * The statement a product function runs, with the values it binds: the first one that
 * `pattern` fits, its spaces folded. It is taken from the running code, so that a statement
 * measured here is the one the product has. Connections that `run` opens itself count too.
 */
function statementOf(run, pattern) {
  const { prepare } = DatabaseSync.prototype;
  let found = null;
  DatabaseSync.prototype.prepare = function (text, ...rest) {
    const statement = prepare.call(this, text, ...rest);
    const sql = text.replace(/\s+/g, " ").trim();
    if (found !== null || !pattern.test(sql)) return statement;
    for (const method of ["all", "get", "iterate"]) {
      const read = statement[method].bind(statement);
      statement[method] = (...params) => {
        found ??= { sql, params };
        return read(...params);
      };
    }
    return statement;
  };
  try {
    run();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
  }
  if (found === null) throw new Error(`No statement was run that fits ${pattern}`);
  return found;
}

/**
 * Build the catalog of hot SQLite queries from local-store, local-projection, local-readings,
 * local-integration-store, resources/sessions, and integrity, each read off the function that
 * runs it. `database` is the seeded one, and `directory` is where it lies.
 */
export function buildQueryBenchmarks(database, directory, seeded) {
  const { nowMs, samples } = seeded;
  const nowIso = isoAt(nowMs);
  const dayAgo = isoAt(nowMs - DAY_MS);
  const monthAgo = isoAt(nowMs - 30 * DAY_MS);
  const twoMonthsAgo = isoAt(nowMs - 60 * DAY_MS);

  const pageIds = samples.samplePageSessionIds.slice(0, 40);
  const pidList = samples.hotPids.length > 0 ? samples.hotPids : [10_000, 10_001, 10_002];
  const boundary = {
    credentialId: "a".repeat(32),
    repoId: null,
    requestedUntil: nowIso,
    confidentialSince: null,
    confidentialUntil: null,
  };

  const overview = () =>
    buildLocalOverviewOn(database, { nowMs, rangeDays: 30, neverRepoIds: new Set() });
  const developerModel = () => buildLocalDeveloperModelOn(database, { nowMs, rangeDays: 30 });
  const measuredSessions = () => measuredSessionIdsOn(database, usageReading(database), twoMonthsAgo, nowIso);
  const scoreboard = () =>
    readScoreboardRowsOn(database, { since: monthAgo, until: nowIso, repoId: null });

  return [
    {
      name: "local-projection:TOKENS_SQL (60d measuredSessionIdsOn)",
      source: "local-projection/shared.ts measuredSessionIdsOn",
      ...statementOf(measuredSessions, /kind = 'session\.tokens'/),
    },
    {
      name: "local-projection:START_SQL (60d developer model)",
      source: "local-projection/developer-model.ts buildLocalDeveloperModelOn",
      ...statementOf(developerModel, /WHERE kind = 'session\.start' AND at >= /),
    },
    {
      name: "local-projection:SURVIVAL_SQL (30d developer model)",
      source: "local-projection/developer-model.ts buildLocalDeveloperModelOn",
      ...statementOf(developerModel, /WHERE kind = 'session\.linesurvival' AND at >= /),
    },
    {
      name: "local-projection:startDeclarationsReader (per session)",
      source: "local-projection/shared.ts startDeclarationsReader",
      ...statementOf(
        () => startDeclarationsReader(database)(samples.heavy),
        /session_id = \? AND kind = 'session\.start'/,
      ),
    },
    {
      name: "local-projection:currentToolFor (per live session)",
      source: "local-projection/live.ts currentToolFor",
      ...statementOf(() => currentToolFor(database, samples.heavy), /kind = 'tool\.call'/),
    },
    {
      name: "local-projection:priorSnapshot (straddling carrier)",
      source: "local-projection/overview/context.ts overviewFoldContext",
      ...statementOf(overview, /session_id = \? AND kind = 'session\.tokens' AND at < \?/),
      // The first session it asks for may have no snapshot, and this one has.
      params: [samples.straddling[0] ?? samples.heavy, monthAgo, monthAgo],
    },
    {
      name: "local-projection:resolveLocalSurvivalSessionAgents (40 sessions)",
      source: "local-projection/overview-rollups.ts resolveLocalSurvivalSessionAgents",
      ...statementOf(
        () =>
          resolveLocalSurvivalSessionAgents(
            database,
            pageIds.map((sessionId) => ({ sessionId })),
            () => ({ agent: "unknown" }),
          ),
        /kind = 'session\.start'/,
      ),
    },
    {
      name: "local-projection:filesInPlayFor (live session)",
      source: "local-projection/live.ts filesInPlayFor",
      ...statementOf(
        () => filesInPlayFor(database, { sessionId: samples.heavy }, monthAgo),
        /kind = 'tool\.call' AND at >= /,
      ),
    },
    {
      name: "local-projection:agentFirstSeen (GROUP BY agent)",
      source: "local-projection/overview/resident.ts foldResidentSessions",
      ...statementOf(overview, /GROUP BY agent$/),
    },
    {
      name: "local-projection:measuredSessionIdsOn (local_session leg)",
      source: "local-projection/shared.ts measuredSessionIdsOn",
      ...statementOf(measuredSessions, /FROM local_session/),
    },
    {
      name: "local-projection:residentRows (30d)",
      source: "local-projection/overview/context.ts overviewFoldContext",
      ...statementOf(overview, /^SELECT \* FROM local_session WHERE last_event_at >= /),
    },
    {
      name: "local-projection:buildLocalLive count of the live sessions",
      source: "local-projection/live.ts buildLocalLive",
      ...statementOf(
        () => buildLocalLive({ directory, nowMs, rowBudget: Number.MAX_SAFE_INTEGER }),
        /^SELECT COUNT\(\*\) AS n/,
      ),
    },
    {
      name: "local-store:listLocalSessionPage (repoId filter)",
      source: "local-store/queries.ts listLocalSessionPageOn",
      ...statementOf(
        () => listLocalSessionPage({ directory, repoIds: [samples.repoScopedRepoId], limit: 100 }),
        /^SELECT \* FROM local_session/,
      ),
    },
    {
      name: "local-store:replayLocalSession (heavy session)",
      source: "local-store/queries.ts replayLocalSession",
      ...statementOf(() => replayLocalSession(samples.heavy, directory), /FROM local_event/),
    },
    {
      name: "local-store:localHistoryCounts session counts",
      source: "local-store/queries.ts localHistoryCounts",
      ...statementOf(() => localHistoryCounts(directory), /AS sessions/),
    },
    {
      name: "local-integration:readLocalDeclaredCapabilitiesIn (40 sessions)",
      source: "local-integration-store/capabilities.ts readLocalDeclaredCapabilitiesIn",
      ...statementOf(
        () => readLocalDeclaredCapabilitiesIn(database, pageIds),
        /kind = 'session\.start'/,
      ),
    },
    {
      name: "local-integration:localIntegrationObservedWindowIn (repoId 30d)",
      source: "local-integration-store/queries.ts localIntegrationObservedWindowIn",
      ...statementOf(
        () =>
          localIntegrationObservedWindowIn(
            database,
            { ...boundary, repoId: samples.repoScopedRepoId, requestedSince: monthAgo },
            nowMs,
          ),
        /AS last FROM local_session/,
      ),
    },
    {
      name: "local-integration:listLocalIntegrationProjectRepositories (90d)",
      source: "local-integration-store/queries.ts listLocalIntegrationProjectRepositories",
      ...statementOf(
        () =>
          listLocalIntegrationProjectRepositories(
            { ...boundary, requestedSince: isoAt(nowMs - 90 * DAY_MS) },
            { directory, limit: 100, nowMs },
          ),
        /^WITH admitted AS/,
      ),
    },
    {
      name: "local-private:preflight machine.load (15m)",
      source: "local-readings/preflight-parts.ts readNewestMachineLoadOn",
      ...statementOf(() => readNewestMachineLoadOn(database, nowMs), /kind = 'machine\.load'/),
    },
    {
      name: "local-private:preflight active collisions (20 active sessions)",
      source: "local-readings/preflight-parts.ts readNewestCallsOn",
      ...statementOf(() => {
        const active = samples.live
          .slice(0, 20)
          .map((sessionId) => readLocalIntegrationSessionIn(database, sessionId));
        readFileOverlapsOn(database, { active, lineage: new Map(), until: nowIso });
      }, /kind = 'tool\.call'/),
    },
    {
      name: "local-private:preflight recent integrity (24h)",
      source: "local-readings/preflight-parts.ts readIntegrityCountsOn",
      ...statementOf(
        () => readIntegrityCountsOn(database, { since: dayAgo, until: nowIso, repoIds: null }),
        /kind = 'session\.integrity'/,
      ),
    },
    {
      name: "local-private:LOCAL_USAGE_LIMIT_ROWS_SQL (7d)",
      source: "local-readings/quota.ts readUsageLimitsOn",
      ...statementOf(() => readUsageLimitsOn(database, nowMs), /kind = 'agent\.quota'/),
    },
    {
      name: "local-private:scoreboard straddling carrier baseline (30d)",
      source: "local-readings/scoreboard.ts readScoreboardRowsOn",
      ...statementOf(scoreboard, /kind = 'session\.tokens' AND session_id IN \([?, ]+\) AND at < \?/),
    },
    {
      name: "local-private:scoreboard zero-call residents (30d)",
      source: "local-readings/scoreboard.ts readScoreboardRowsOn",
      ...statementOf(scoreboard, /kind = 'session\.tokens' AND session_id IN \([?, ]+\)$/),
    },
    {
      name: "resources/sessions:hostBindingsFor (32 pids)",
      source: "resources/sessions.ts hostBindingsFor",
      ...statementOf(() => {
        const sessions = openHistorySessions(directory);
        try {
          sessions?.hostBindingsFor(pidList);
        } finally {
          sessions?.close();
        }
      }, /FROM local_session_pid WHERE pid IN/),
    },
    {
      name: "integrity/contention:lineage roots scan",
      source: "integrity/contention.ts detectActiveContention",
      ...statementOf(
        () => detectActiveContention(database, { nowMs }),
        /parent_session_id IS NOT NULL OR/,
      ),
    },
  ];
}

export function explainQueryPlan(database, sql, params = []) {
  const rows = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((row) => String(row.detail));
}

function measureQuery(database, query, iterations) {
  const stmt = database.prepare(query.sql);
  // Warmup pass
  const firstRows = stmt.all(...query.params);
  const timings = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    stmt.all(...query.params);
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return {
    name: query.name,
    source: query.source,
    rows: firstRows.length,
    medianMs: Number(median(timings).toFixed(3)),
    p95Ms: Number(percentile(timings, 0.95).toFixed(3)),
    plan: explainQueryPlan(database, query.sql, query.params),
  };
}

/**
 * The window folds a dashboard waits for, at every range it offers.
 *
 * `neverRepoIds` is passed empty because an absent option reads the repository
 * ledger from disk, and this script reads no collector state but its own.
 */
function windowFoldCases(database, seeded) {
  return [7, 30, 90].flatMap((rangeDays) => [
    {
      name: `e2e:buildLocalOverviewOn (${rangeDays}d)`,
      servesBody: true,
      fn: () =>
        buildLocalOverviewOn(database, {
          nowMs: seeded.nowMs,
          rangeDays,
          neverRepoIds: new Set(),
        }),
    },
    {
      name: `e2e:buildLocalDeveloperModelOn (${rangeDays}d)`,
      servesBody: true,
      fn: () =>
        buildLocalDeveloperModelOn(database, {
          nowMs: seeded.nowMs,
          rangeDays,
        }),
    },
  ]);
}

/**
 * The part of serving a projection that stays on the plane's main thread after
 * a worker has folded it: turning the value into the response body.
 */
function measureBody(value, iterations) {
  const toBody = () => Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const bodyBytes = toBody().byteLength; // warmup
  const timings = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    toBody();
    timings.push(performance.now() - start);
  }
  timings.sort((a, b) => a - b);
  return { bodyBytes, stringifyMedianMs: Number(median(timings).toFixed(3)) };
}

/** Measure selected end-to-end API functions against the sandboxed directory. */
async function measureEndToEnd(directory, database, seeded, iterations) {
  const now = new Date(seeded.nowMs);
  const nowIso = now.toISOString();
  const principal = {
    credentialId: "a".repeat(32),
    audience: "http://127.0.0.1:4317/mcp/private",
    authorizedAt: nowIso,
    scopes: new Set([
      "period:read",
      "sessions:read",
      "replay:read",
      "limits:read",
      "live:read",
      "repos:read",
    ]),
    restrictions: {
      repoId: null,
      dataNotBefore: null,
      dataNotAfter: null,
    },
  };
  database
    .prepare(
      `INSERT OR IGNORE INTO local_integration_credential (
         credential_id, secret_hash, audience, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?)`,
    )
    .run(
      principal.credentialId,
      "b".repeat(64),
      principal.audience,
      isoAt(seeded.nowMs - DAY_MS),
      isoAt(seeded.nowMs + 30 * DAY_MS),
    );
  const verifySessionRef = ensureLocalIntegrationSessionRefIn(
    database,
    seeded.samples.verify,
    nowIso,
  );

  const cases = [
    {
      name: "e2e:listLocalSessionPage (repoId)",
      fn: () =>
        listLocalSessionPage({
          directory,
          repoIds: [seeded.samples.repoScopedRepoId],
          limit: 50,
        }),
    },
    {
      name: "e2e:replayLocalSession (heavy)",
      fn: () => replayLocalSession(seeded.samples.heavy, directory),
    },
    {
      name: "e2e:localHistoryCounts",
      fn: () => localHistoryCounts(directory),
    },
    {
      name: "e2e:buildLocalLive",
      fn: () => buildLocalLive({ directory, nowMs: seeded.nowMs }),
    },
    {
      name: "e2e:buildLocalSessionPage (repoId)",
      fn: () =>
        buildLocalSessionPage({
          directory,
          repoIds: [seeded.samples.repoScopedRepoId],
          limit: 50,
          nowMs: seeded.nowMs,
        }),
    },
    {
      name: "e2e:buildLocalSessionOutcomeOnDatabase (heavy)",
      fn: () =>
        buildLocalSessionOutcomeOnDatabase(database, seeded.samples.heavy, {
          nowMs: seeded.nowMs,
        }),
    },
    {
      name: "e2e:buildLocalReplayOnDatabase (heavy)",
      fn: () =>
        buildLocalReplayOnDatabase(database, seeded.samples.heavy, {
          nowMs: seeded.nowMs,
        }),
    },
    {
      name: "e2e:queryLocalPrivatePreflight",
      fn: () => queryLocalPrivatePreflight(principal, {}, { directory, now }),
    },
    {
      name: "e2e:queryLocalPrivateVerifyRun",
      fn: () =>
        queryLocalPrivateVerifyRun(principal, verifySessionRef, {
          directory,
          now,
        }),
    },
    {
      name: "e2e:queryLocalPrivateUsageLimits",
      fn: () => queryLocalPrivateUsageLimits(principal, { directory, now }),
    },
    {
      name: "e2e:buildLocalScoreboardFoldOn (7d scoped)",
      fn: () =>
        buildLocalScoreboardFoldOn(database, {
          nowMs: seeded.nowMs,
          rangeDays: 7,
          boundary: {
            repoIds: [seeded.samples.repoScopedRepoId],
            requestedSince: isoAt(seeded.nowMs - 7 * DAY_MS),
            requestedUntil: nowIso,
            confidentialSince: null,
            confidentialUntil: null,
          },
        }),
    },
    {
      name: "e2e:listLocalIntegrationSessionPage (repoId)",
      fn: () =>
        listLocalIntegrationSessionPage(
          {
            credentialId: principal.credentialId,
            repoIds: [seeded.samples.repoScopedRepoId],
            requestedSince: isoAt(seeded.nowMs - 90 * DAY_MS),
            requestedUntil: nowIso,
            confidentialSince: null,
            confidentialUntil: null,
          },
          { directory, limit: 50, cursor: null, nowMs: seeded.nowMs },
        ),
    },
    {
      name: "e2e:listLocalIntegrationProjectRepositories (90d)",
      fn: () =>
        listLocalIntegrationProjectRepositories(
          {
            credentialId: principal.credentialId,
            repoId: null,
            requestedSince: isoAt(seeded.nowMs - 90 * DAY_MS),
            requestedUntil: nowIso,
            confidentialSince: null,
            confidentialUntil: null,
          },
          { directory, limit: 50, nowMs: seeded.nowMs },
        ),
    },
    {
      name: "e2e:resources/sessions.hostBindingsFor (32 pids)",
      fn: () => {
        const hs = openHistorySessions(directory);
        try {
          return hs?.hostBindingsFor(seeded.samples.hotPids);
        } finally {
          hs?.close();
        }
      },
    },
    ...windowFoldCases(database, seeded),
  ];

  // The worker that answers does not hold the process open.
  const waiting = setInterval(() => {}, 1_000);
  const measured = [];
  for (const item of cases) {
    const value = await item.fn(); // warmup
    const timings = [];
    for (let i = 0; i < iterations; i += 1) {
      const start = performance.now();
      // Only a read that waits for its answer pays for the wait.
      const answer = item.fn();
      if (answer instanceof Promise) await answer;
      timings.push(performance.now() - start);
    }
    timings.sort((a, b) => a - b);
    measured.push({
      name: item.name,
      medianMs: Number(median(timings).toFixed(3)),
      p95Ms: Number(percentile(timings, 0.95).toFixed(3)),
      ...(item.servesBody ? measureBody(value, iterations) : {}),
    });
  }
  clearInterval(waiting);
  return measured;
}

/**
 * Run the full sandboxed benchmark. If `extraIndexes` is provided, measures
 * baseline first, applies `extraIndexes`, and measures again so exact
 * before/after speedups are computed on the exact same seeded DB.
 */
export async function runScaleBenchmark(options = {}) {
  const iterations = options.iters ?? 7;
  const dir = mkdtempSync(join(tmpdir(), "seorak-scale-"));
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  const onSignal = (signal) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const database = openLocalHistory(dir);
    try {
      // Optional: drop specified indexes BEFORE seeding so baseline DB size
      // and index build time reflect a true v16 -> v17 upgrade without freelist noise.
      if (Array.isArray(options.dropIndexesBeforeBaseline)) {
        for (const idx of options.dropIndexesBeforeBaseline) {
          database.exec(`DROP INDEX IF EXISTS "${idx}"`);
        }
      }

      const seedStart = performance.now();
      const seeded = seedSyntheticLocalHistory(database, {
        sessions: options.sessions ?? 10_500,
        eventsPerSession: options.eventsPerSession ?? 48,
        seed: options.seed ?? DEFAULT_BENCH_SEED,
        loadSnapshotsPerHour:
          options.loadSnapshotsPerHour ?? DEFAULT_BENCH_LOAD_SNAPSHOTS_PER_HOUR,
        verifySample: true,
      });
      const seedMs = Number((performance.now() - seedStart).toFixed(1));
      const dbPath = localHistoryDatabasePath(dir);
      const schemaVersion = Number(
        database.prepare("PRAGMA user_version").get().user_version,
      );

      database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const beforeSizeBytes = statSync(dbPath).size;
      const queries = buildQueryBenchmarks(database, dir, seeded);
      const beforeQueries = queries.map((q) => measureQuery(database, q, iterations));
      const beforeE2e = options.skipE2e
        ? []
        : await measureEndToEnd(dir, database, seeded, Math.min(iterations, 5));

      let indexBuildMs = null;
      let afterSizeBytes = beforeSizeBytes;
      let afterQueries = null;
      let afterE2e = null;

      if (Array.isArray(options.applyIndexesAfterBaseline) && options.applyIndexesAfterBaseline.length > 0) {
        const idxStart = performance.now();
        database.exec(options.applyIndexesAfterBaseline.join("\n"));
        indexBuildMs = Number((performance.now() - idxStart).toFixed(1));
        database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        afterSizeBytes = statSync(dbPath).size;
        afterQueries = queries.map((q) => measureQuery(database, q, iterations));
        afterE2e = options.skipE2e
          ? []
          : await measureEndToEnd(dir, database, seeded, Math.min(iterations, 5));
      }

      return {
        schemaVersion,
        seed: seeded.seed,
        sessions: seeded.sessions,
        displayableSessions: seeded.displayableSessions,
        events: seeded.events,
        kindCounts: seeded.kindCounts,
        seedMs,
        beforeSizeBytes,
        afterSizeBytes,
        indexBuildMs,
        beforeQueries,
        afterQueries,
        beforeE2e,
        afterE2e,
      };
    } finally {
      database.close();
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    cleanup();
  }
}

function formatReport(report) {
  const lines = [];
  lines.push(
    `Synthetic 10x-Scale Benchmark (schema v${report.schemaVersion}, seed=${report.seed})`,
  );
  lines.push(
    `Rows: ${report.events.toLocaleString()} local_event, ${report.sessions.toLocaleString()} local_session (${report.displayableSessions.toLocaleString()} displayable) | Seed time: ${report.seedMs} ms | DB size: ${(report.beforeSizeBytes / 1024 / 1024).toFixed(1)} MiB`,
  );
  if (report.indexBuildMs !== null) {
    lines.push(
      `Index build time: ${report.indexBuildMs} ms | DB size after indexes: ${(report.afterSizeBytes / 1024 / 1024).toFixed(1)} MiB`,
    );
  }
  lines.push("");
  lines.push("SQL Queries:");
  for (let i = 0; i < report.beforeQueries.length; i += 1) {
    const b = report.beforeQueries[i];
    const a = report.afterQueries ? report.afterQueries[i] : null;
    if (a) {
      const speedup = a.medianMs > 0 ? (b.medianMs / a.medianMs).toFixed(2) : "inf";
      lines.push(
        `  ${b.name}: ${b.medianMs}ms (p95 ${b.p95Ms}ms) -> ${a.medianMs}ms (p95 ${a.p95Ms}ms) [${speedup}x] rows=${b.rows}`,
      );
      lines.push(`    BEFORE PLAN: ${b.plan.join(" | ")}`);
      lines.push(`    AFTER  PLAN: ${a.plan.join(" | ")}`);
    } else {
      lines.push(
        `  ${b.name}: ${b.medianMs}ms (p95 ${b.p95Ms}ms) rows=${b.rows}`,
      );
      lines.push(`    PLAN: ${b.plan.join(" | ")}`);
    }
  }
  if (report.beforeE2e.length > 0) {
    lines.push("");
    lines.push("End-to-End Entrypoints:");
    for (let i = 0; i < report.beforeE2e.length; i += 1) {
      const b = report.beforeE2e[i];
      const a = report.afterE2e ? report.afterE2e[i] : null;
      if (a) {
        const speedup = a.medianMs > 0 ? (b.medianMs / a.medianMs).toFixed(2) : "inf";
        lines.push(
          `  ${b.name}: ${b.medianMs}ms (p95 ${b.p95Ms}ms) -> ${a.medianMs}ms (p95 ${a.p95Ms}ms) [${speedup}x]`,
        );
      } else {
        lines.push(`  ${b.name}: ${b.medianMs}ms (p95 ${b.p95Ms}ms)`);
      }
      if (b.bodyBytes !== undefined) {
        lines.push(
          `    BODY: ${b.bodyBytes.toLocaleString()} bytes, ${b.stringifyMedianMs}ms to stringify on the main thread`,
        );
      }
    }
  }
  return lines.join("\n");
}

const V17_INDEX_NAMES = [
  "idx_local_event_tokens_at",
  "idx_local_event_start_at",
  "idx_local_event_survival_at",
  "idx_local_event_machine_load_at",
  "idx_local_event_session_start_seq",
  "idx_local_event_session_tokens_at",
  "idx_local_session_repo_recent",
  "idx_local_session_displayable_activity",
  "idx_local_session_displayable_agent",
  "idx_local_session_measured_at",
  "idx_local_session_pid_pid",
];

const V17_INDEX_DDL = [
  "CREATE INDEX IF NOT EXISTS idx_local_event_tokens_at ON local_event (at, local_seq) WHERE kind = 'session.tokens';",
  "CREATE INDEX IF NOT EXISTS idx_local_event_start_at ON local_event (at, local_seq) WHERE kind = 'session.start';",
  "CREATE INDEX IF NOT EXISTS idx_local_event_survival_at ON local_event (at, local_seq) WHERE kind = 'session.linesurvival';",
  "CREATE INDEX IF NOT EXISTS idx_local_event_machine_load_at ON local_event (at, local_seq) WHERE kind = 'machine.load';",
  "CREATE INDEX IF NOT EXISTS idx_local_event_session_start_seq ON local_event (session_id, local_seq) WHERE kind = 'session.start';",
  "CREATE INDEX IF NOT EXISTS idx_local_event_session_tokens_at ON local_event (session_id, at, local_seq) WHERE kind = 'session.tokens';",
  "CREATE INDEX IF NOT EXISTS idx_local_session_repo_recent ON local_session (repo_id, last_event_at DESC, session_id);",
  "CREATE INDEX IF NOT EXISTS idx_local_session_displayable_activity ON local_session (last_event_at DESC, session_id, repo_id, ended_at) WHERE length(repo_id) = 64 AND repo_id NOT GLOB '*[^0-9a-f]*';",
  "CREATE INDEX IF NOT EXISTS idx_local_session_displayable_agent ON local_session (agent, started_at, repo_id) WHERE length(repo_id) = 64 AND repo_id NOT GLOB '*[^0-9a-f]*';",
  "CREATE INDEX IF NOT EXISTS idx_local_session_measured_at ON local_session (last_event_at DESC, session_id, tool_call_count) WHERE tool_call_count > 0;",
  "CREATE INDEX IF NOT EXISTS idx_local_session_pid_pid ON local_session_pid (pid, process_started_at_ms);",
];

if (
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const { values } = parseArgs({
    options: {
      sessions: { type: "string" },
      "events-per-session": { type: "string" },
      seed: { type: "string" },
      iters: { type: "string" },
      "load-snapshots-per-hour": { type: "string" },
      json: { type: "boolean", default: false },
      "skip-e2e": { type: "boolean", default: false },
      "compare-v16": { type: "boolean", default: false },
    },
    strict: true,
  });
  const parsePosInt = (raw, fallback) => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error(`Expected positive integer, got: ${raw}`);
    }
    return n;
  };
  const report = await runScaleBenchmark({
    sessions: parsePosInt(values.sessions, 10_500),
    eventsPerSession: parsePosInt(values["events-per-session"], 48),
    seed: parsePosInt(values.seed, DEFAULT_BENCH_SEED),
    iters: parsePosInt(values.iters, 7),
    loadSnapshotsPerHour: parsePosInt(
      values["load-snapshots-per-hour"],
      DEFAULT_BENCH_LOAD_SNAPSHOTS_PER_HOUR,
    ),
    skipE2e: values["skip-e2e"],
    ...(values["compare-v16"]
      ? {
          dropIndexesBeforeBaseline: V17_INDEX_NAMES,
          applyIndexesAfterBaseline: V17_INDEX_DDL,
        }
      : {}),
  });
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReport(report));
  }
}
