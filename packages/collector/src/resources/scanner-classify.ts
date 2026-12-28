import { lstatSync } from "node:fs";
import { hostLiveness, readProjectNames, type OwnerFacts } from "../actions/owner.ts";
import { CLASSIFY_SNAPSHOT_MAX_AGE_MS, classifyGroupRecord, classifyRecord, type EvidenceSources } from "./evidence.ts";
import type { ProcessRecord, ProcessSnapshot } from "./platform/types.ts";
import type { WalkState } from "./platform/walker.ts";
import { failClosedClassifier, type ResourceClassificationNow } from "./query.ts";
import { measureItems, storeMeasure } from "./scanner-measure.ts";
import {
  CLASSIFY_PAGE,
  MEASURE_BATCH,
  OWNER_TABLE_MAX_AGE_MS,
  SNAPSHOTS,
  iso,
  presentIds,
  readMeasure,
  rollUpGroups,
  unverifiedGroup,
  upsertChanged,
  type CycleState,
  type MeasureState,
  type ScanPassInput,
  type ScanPassResult,
} from "./scanner-state.ts";
import type { HistorySessions } from "./sessions.ts";
import type { ResourceRecord, ResourceStore } from "./store.ts";

const FLAGGED = `SELECT resource_id FROM resource
  WHERE gone_at IS NULL AND location_type = 'path' AND json_extract(facts_json, '$.remeasure') = 1
  ORDER BY resource_id LIMIT ?`;

export type ClassifySourcesBuilder = (
  input: ScanPassInput,
  cycle: CycleState,
  now: () => number,
  owners: readonly string[],
) => EvidenceSources;

/**
 * Ensure `SNAPSHOTS` holds a snapshot young enough for the classify phase
 * (`CLASSIFY_SNAPSHOT_MAX_AGE_MS`, B1 re-check R3).
 */
async function ensureClassifySnapshot(
  input: ScanPassInput,
  cycle: CycleState,
  deadline: number,
  now: () => number,
): Promise<ProcessSnapshot | null> {
  const { store, adapter } = input;
  const held = SNAPSHOTS.get(store);
  if (
    held !== undefined &&
    held.cycleStartedAt === cycle.startedAt &&
    now() - held.atMs < CLASSIFY_SNAPSHOT_MAX_AGE_MS
  ) {
    return held.snapshot;
  }
  if (input.processes === false) return null;
  const askedAtMs = now();
  const timeoutMs = Math.max(1_000, deadline - askedAtMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let snapshot: ProcessSnapshot | null;
  try {
    const answer = await Promise.race([
      adapter.processSnapshot({ timeoutMs }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref();
      }),
    ]);
    snapshot = answer ?? null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (snapshot === null) return null;
  SNAPSHOTS.set(store, { cycleStartedAt: cycle.startedAt, atMs: askedAtMs, snapshot });
  return snapshot;
}

/** Classify one row and write the answer; a row that asks for another walk is flagged for one when `flag` allows. */
async function classifyAndStore(store: ResourceStore, record: ResourceRecord, sources: EvidenceSources, flag: boolean): Promise<void> {
  let verdict: ResourceClassificationNow;
  let remeasure = false;
  try {
    ({ result: verdict, remeasure } = await classifyRecord(record, sources));
  } catch {
    verdict = failClosedClassifier(record, new Date(sources.now()));
  }
  const { remeasure: _old, ...facts } = record.facts;
  store.upsertResource({
    ...record,
    classification: { state: verdict.state, reasons: verdict.reasons, checkedAt: verdict.checkedAt, fingerprint: verdict.fingerprint },
    fix: verdict.fix,
    prevent: verdict.prevent,
    facts: remeasure && flag ? { ...facts, remeasure: true } : facts,
  });
}

async function ownerTable(
  input: ScanPassInput,
  snapshot: ProcessSnapshot | null,
  deadline: number,
  now: () => number,
): Promise<readonly ProcessRecord[] | null> {
  if (snapshot === null) return null;
  const held = SNAPSHOTS.get(input.store);
  if (held !== undefined && held.snapshot === snapshot && now() - held.atMs <= OWNER_TABLE_MAX_AGE_MS) return snapshot.processes;
  const read = input.processTable;
  if (read === undefined) return null;
  const timeoutMs = Math.max(1_000, deadline - now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      read(timeoutMs),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
        timer.unref();
      }),
    ]);
    return Array.isArray(answer) ? answer : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function memberOwnerFacts(input: ScanPassInput, table: readonly ProcessRecord[] | null, history: HistorySessions | null): Omit<OwnerFacts, "nowMs"> {
  const { adapter, context } = input;
  const bound = table === null || history === null ? [] : history.hostBindingsFor(table.map((row) => row.pid));
  return {
    home: context.home,
    projectNames: readProjectNames(context.home, { isProtected: (path) => adapter.isPrivacyProtected(path) }),
    history,
    hosts: bound === null ? null : hostLiveness(table, bound),
  };
}

/**
 * Classify the temp groups from their members, from the group cursor on, as one step.
 */
async function classifyGroups(
  input: ScanPassInput,
  cycle: CycleState,
  deadline: number,
  now: () => number,
  result: ScanPassResult,
  buildSources: ClassifySourcesBuilder,
): Promise<boolean> {
  const { store, adapter } = input;
  const due = () =>
    presentIds(store, "group")
      .map((row) => row.id)
      .filter((id) => cycle.groupAfter === null || id > cycle.groupAfter)
      .sort();
  if (due().length === 0) return true;
  await ensureClassifySnapshot(input, cycle, deadline, now);
  const sources = buildSources(input, cycle, now, []);
  let after = cycle.groupAfter;
  let done = false;
  const table = await ownerTable(input, sources.snapshot, deadline, now);
  const history = input.sessions?.() ?? null;
  try {
    const withOwners: EvidenceSources = { ...sources, owners: memberOwnerFacts(input, table, history) };
    store.transaction(() => {
      result.gone += rollUpGroups(store, adapter, now());
      const ids = due();
      let counted = 0;
      for (const id of ids) {
        if (counted > 0 && now() >= deadline) return;
        after = id;
        counted += 1;
        const record = store.getResource(id);
        if (record === null || record.group === null || record.location.type !== "group" || record.location.pattern === null) continue;
        let eligible: number | null = null;
        let eligibleBytes: number | null = null;
        let verdict: Pick<ResourceRecord, "classification" | "fix" | "prevent">;
        try {
          const answer = classifyGroupRecord(record, withOwners, store);
          const { state, reasons, checkedAt, fingerprint, fix, prevent } = answer.result;
          verdict = { classification: { state, reasons, checkedAt, fingerprint }, fix, prevent };
          ({ eligible, eligibleBytes } = answer);
        } catch {
          verdict = unverifiedGroup(record, withOwners.now());
        }
        store.upsertResource({ ...record, ...verdict, group: { ...record.group, eligible, eligibleBytes } });
      }
      done = true;
    });
  } finally {
    history?.close();
  }
  cycle.groupAfter = after;
  return done;
}

/** Walk flagged rows within the time left, then classify each finished one from its new walk. */
async function remeasureFlagged(
  input: ScanPassInput,
  cycle: CycleState,
  ids: readonly string[],
  deadline: number,
  now: () => number,
  result: ScanPassResult,
  buildSources: ClassifySourcesBuilder,
): Promise<void> {
  const { store, adapter } = input;
  const state = readMeasure(store);
  let walk = state.walk;
  const batch: Array<{ record: ResourceRecord; due: { inode: number; topMtimeMs: number }; resume: WalkState | null }> = [];
  for (const id of ids) {
    const record = store.getResource(id);
    if (record === null || record.location.type !== "path") continue;
    let stat;
    try {
      stat = lstatSync(record.location.path);
    } catch {
      const { remeasure: _gone, ...facts } = record.facts;
      upsertChanged(store, record, { ...record, facts }, now());
      continue;
    }
    const due = { inode: stat.ino, topMtimeMs: Math.floor(stat.mtimeMs) };
    const resumable = walk !== null && walk.resourceId === id && walk.inode === due.inode && walk.topMtimeMs === due.topMtimeMs;
    batch.push({ record, due, resume: resumable ? walk!.state : null });
  }
  if (batch.length === 0) return;
  const measured = await measureItems(
    adapter,
    batch.map((entry) => ({ path: (entry.record.location as { path: string }).path, resume: entry.resume })),
    Math.max(0, deadline - now()),
    result,
  );
  if (measured === null) {
    cycle.classifyWalks = false;
    return;
  }
  const at = now();
  const walked: string[] = [];
  store.transaction(() => {
    for (let index = 0; index < batch.length; index += 1) {
      const entry = batch[index]!;
      const answer = index < measured.length ? measured[index]! : undefined;
      if (answer === undefined) return;
      if (answer !== null && !answer.done) {
        walk = { resourceId: entry.record.resourceId, inode: entry.due.inode, topMtimeMs: entry.due.topMtimeMs, state: answer.state };
        return;
      }
      storeMeasure(store, adapter, entry.record, answer, entry.due.topMtimeMs, at);
      walked.push(entry.record.resourceId);
      result.measured += 1;
      if (walk?.resourceId === entry.record.resourceId) walk = null;
    }
  });
  store.writeState("measure", { v: 1, after: state.after, walk } satisfies MeasureState, iso(now()));
  if (walked.length === 0) return;
  const records = walked.map((id) => store.getResource(id)).filter((record) => record !== null);
  if (records.length > 0) await ensureClassifySnapshot(input, cycle, deadline, now);
  const sources = buildSources(input, cycle, now, records.flatMap((record) => (record.owner.sessionId === null ? [] : [record.owner.sessionId])));
  for (const record of records) await classifyAndStore(store, record, sources, false);
}

/**
 * One step of the classify phase.
 */
export async function classifyStep(
  input: ScanPassInput,
  cycle: CycleState,
  deadline: number,
  now: () => number,
  result: ScanPassResult,
  buildSources: ClassifySourcesBuilder,
): Promise<boolean> {
  const { store } = input;
  if (cycle.classifyWalks) {
    const flagged = store.db.prepare(FLAGGED).all(MEASURE_BATCH) as Array<{ resource_id: string }>;
    if (flagged.length > 0) {
      await remeasureFlagged(input, cycle, flagged.map((row) => row.resource_id), deadline, now, result, buildSources);
      return false;
    }
  }
  const page = store.db
    .prepare(
      "SELECT resource_id FROM resource WHERE gone_at IS NULL AND location_type = 'path' AND resource_id > ? ORDER BY resource_id LIMIT ?",
    )
    .all(cycle.classifyAfter ?? "", CLASSIFY_PAGE) as Array<{ resource_id: string }>;
  if (page.length === 0) return await classifyGroups(input, cycle, deadline, now, result, buildSources);
  const records = page.map((row) => store.getResource(row.resource_id)).filter((record) => record !== null);
  if (records.length > 0) await ensureClassifySnapshot(input, cycle, deadline, now);
  const sources = buildSources(input, cycle, now, records.flatMap((record) => (record.owner.sessionId === null ? [] : [record.owner.sessionId])));
  let classified = 0;
  for (const record of records) {
    if (classified > 0 && now() >= deadline) break;
    await classifyAndStore(store, record, sources, true);
    cycle.classifyAfter = record.resourceId;
    classified += 1;
  }
  if (classified === records.length) cycle.classifyAfter = page.at(-1)!.resource_id;
  return false;
}
