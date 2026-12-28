// Demo fired-interventions, DEMO ONLY. The wedge engine fires on the worker and
// is surfaced via GET /interventions; demo mode has no worker, so this derives a
// believable fired list from the demo overview's own live sessions:
//   stuck  → stuck_loop
//   idle   → went_cold (when silence clears the default threshold)
//   pricey → cost_spike
//   heavy command started into a full machine → full_machine, at most once per
//     project and command per 24 hours, and only with a measured load
// Catalog copy (signalLabel, interruptionLevel, body) comes from SIGNAL_CATALOG /
// buildSignalBody so demo never hand-writes push sentences that could drift.
// The LIVE path NEVER uses this — it reads the real /interventions response.
import {
  DEFAULT_THRESHOLDS,
  SIGNAL_CATALOG,
  buildSignalBody,
} from '@seorak/types';
import type { Intervention, OverviewSnapshot } from '../apiSchemas.js';

function silentMinutes(lastEventAt: string, nowMs: number): number {
  const last = Date.parse(lastEventAt);
  if (!Number.isFinite(last)) return 0;
  return Math.max(0, Math.floor((nowMs - last) / 60_000));
}

export function buildDemoInterventions(overview: OverviewSnapshot): Intervention[] {
  const live = overview.live;
  const machineFires = fullMachineFires(overview);
  if (live.length === 0 && machineFires.length === 0) return [];

  const nowMs = Date.now();
  const out: Intervention[] = [];
  const usedSessionIds = new Set<string>();

  const stuck = live.find((s) => s.status === 'stuck');
  if (stuck) {
    const meta = SIGNAL_CATALOG.stuck_loop;
    const tool = stuck.currentTool ?? 'Bash';
    out.push({
      kind: 'stuck_loop',
      sessionId: stuck.sessionId,
      project: stuck.project,
      repoId: stuck.repoId,
      triggeredAt: stuck.lastEventAt,
      signalLabel: meta.label,
      body: buildSignalBody({
        signalId: 'stuck_loop',
        tool,
        count: Math.max(3, DEFAULT_THRESHOLDS.stuckLoopRepeatedToolCalls),
        failing: true,
      }),
      deepLink: `seorak://session/${stuck.sessionId}`,
      interruptionLevel: meta.interruptionLevel,
    });
    usedSessionIds.add(stuck.sessionId);
  }

  const idle = live.find(
    (s) =>
      s.status === 'idle' &&
      !usedSessionIds.has(s.sessionId) &&
      silentMinutes(s.lastEventAt, nowMs) >= DEFAULT_THRESHOLDS.wentColdMinutes,
  );
  if (idle) {
    const meta = SIGNAL_CATALOG.went_cold;
    const quiet = Math.max(
      DEFAULT_THRESHOLDS.wentColdMinutes,
      silentMinutes(idle.lastEventAt, nowMs),
    );
    out.push({
      kind: 'went_cold',
      sessionId: idle.sessionId,
      project: idle.project,
      repoId: idle.repoId,
      triggeredAt: idle.lastEventAt,
      signalLabel: meta.label,
      body: buildSignalBody({ signalId: 'went_cold', silentMinutes: quiet }),
      deepLink: `seorak://session/${idle.sessionId}`,
      interruptionLevel: meta.interruptionLevel,
    });
    usedSessionIds.add(idle.sessionId);
  }

  const priciest = [...live]
    .filter((s) => !usedSessionIds.has(s.sessionId))
    .sort((a, b) => (b.costUsd ?? 0) - (a.costUsd ?? 0))[0];
  if (priciest && priciest.costUsd != null && priciest.costUsd >= DEFAULT_THRESHOLDS.costSpikeUsd) {
    const meta = SIGNAL_CATALOG.cost_spike;
    out.push({
      kind: 'cost_spike',
      sessionId: priciest.sessionId,
      project: priciest.project,
      repoId: priciest.repoId,
      triggeredAt: priciest.lastEventAt,
      signalLabel: meta.label,
      body: buildSignalBody({
        signalId: 'cost_spike',
        costUsd: priciest.costUsd,
        capUsd: DEFAULT_THRESHOLDS.costSpikeUsd,
      }),
      deepLink: `seorak://session/${priciest.sessionId}`,
      interruptionLevel: meta.interruptionLevel,
    });
  }

  out.push(...machineFires);

  return out;
}

const DAY_MS = 24 * 60 * 60_000;

/** At most one fire per project and command per rolling 24 hours, from commands
 *  whose load at start was measured. A command with no sampled load never
 *  borrows a made-up one. */
function fullMachineFires(overview: OverviewSnapshot): Intervention[] {
  const meta = SIGNAL_CATALOG.full_machine;
  const lastFiredByKey = new Map<string, number>();
  const out: Intervention[] = [];
  const starts = [...(overview.machine?.heavyCommands ?? [])]
    .filter(
      (c) =>
        c.startedIntoFullMachine &&
        c.load1mAtStart !== null &&
        c.peakCores >= DEFAULT_THRESHOLDS.heavyCommandMinCores,
    )
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  for (const cmd of starts) {
    const atMs = Date.parse(cmd.startedAt);
    if (!Number.isFinite(atMs)) continue;
    const dedupeKey = `${cmd.repoId ?? ''}:${cmd.command}`;
    const prevMs = lastFiredByKey.get(dedupeKey);
    if (prevMs !== undefined && atMs - prevMs < DAY_MS) continue;
    lastFiredByKey.set(dedupeKey, atMs);
    out.push({
      kind: 'full_machine',
      sessionId: cmd.sessionId ?? '',
      project: cmd.project ?? 'This machine',
      repoId: cmd.repoId ?? '',
      triggeredAt: cmd.startedAt,
      signalLabel: meta.label,
      body: buildSignalBody({
        signalId: 'full_machine',
        command: cmd.command,
        commandCores: Math.round(cmd.peakCores * 10) / 10,
        load1m: Math.round(cmd.load1mAtStart! * 10) / 10,
        cpuCores: cmd.cpuCores,
      }),
      deepLink: cmd.sessionId ? `seorak://session/${cmd.sessionId}` : 'seorak://home',
      interruptionLevel: meta.interruptionLevel,
    });
  }
  return out.reverse();
}
