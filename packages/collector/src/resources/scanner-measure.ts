import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { MeasureItem, PlatformAdapter } from "./platform/types.ts";
import { finishWalk, hasDeferredFolders, type WalkResult, type WalkState } from "./platform/walker.ts";
import {
  CLONE_IDS_KEPT,
  MEASURE_BATCH,
  MEASURE_PAGE,
  MEMBER_MEASURE_BATCH,
  iso,
  readMeasure,
  readMemberWalk,
  rollUpGroups,
  upsertChanged,
  type MeasureState,
  type MemberWalk,
  type ScanPassInput,
  type ScanPassResult,
} from "./scanner-state.ts";
import {
  TEMP_MEMBER_ENTRIES_MAX,
  TEMP_MEMBER_FLAGS,
  sizeDue,
  type ResourceRecord,
  type ResourceStore,
  type TempMember,
  type TempMemberMeasure,
} from "./store.ts";

/** Due for sizing by store.ts `sizeDue`. */
function dueStat(record: ResourceRecord, nowMs: number): { inode: number; topMtimeMs: number } | null {
  if (record.location.type !== "path") return null;
  let stat;
  try {
    stat = lstatSync(record.location.path);
  } catch {
    return null;
  }
  const topMtimeMs = Math.floor(stat.mtimeMs);
  return sizeDue(record, { ino: stat.ino, topMtimeMs }, nowMs) ? { inode: stat.ino, topMtimeMs } : null;
}

export function storeMeasure(
  store: ResourceStore,
  adapter: PlatformAdapter,
  record: ResourceRecord,
  result: WalkResult | null,
  topMtimeMs: number,
  nowMs: number,
): void {
  const measure = result === null ? null : finishWalk(result.state);
  // A walk answers the classify phase's request for one.
  const { remeasure: _answered, ...facts } = record.facts;
  const next: ResourceRecord = {
    ...record,
    bytes: {
      apparent: measure?.apparentBytes ?? null,
      private: measure?.privateBytes ?? null,
      basis: measure === null ? null : adapter.bytesBasis,
      measuredAt: iso(nowMs),
      topMtimeMs,
    },
    lastActivityAt:
      measure?.newestMtimeMs === null || measure?.newestMtimeMs === undefined ? record.lastActivityAt : iso(measure.newestMtimeMs),
    facts:
      measure === null
        ? { ...facts, measure: null }
        : {
            ...facts,
            measure: {
              files: measure.files,
              dirs: measure.dirs,
              datalessFiles: measure.datalessFiles,
              datalessDirs: measure.datalessDirs,
              unreadableDirs: measure.unreadableDirs,
              mounts: measure.mounts,
              sharedHardLinks: measure.sharedHardLinks,
              cloneIds: measure.cloneIds.slice(0, CLONE_IDS_KEPT),
              git: measure.git,
              credentialNames: measure.credentialNames,
            },
          },
  };
  upsertChanged(store, record, next, nowMs);
}

/**
 * Measure `items` within `budgetMs`. A walk with folders waiting for a spawn
 * of their own is measured alone, and can carry the pass past its budget by
 * that one listing, so the pass ends after it (ADR 011 decision 11).
 */
export async function measureItems(
  adapter: PlatformAdapter,
  items: readonly MeasureItem[],
  budgetMs: number,
  result: ScanPassResult,
): Promise<Array<WalkResult | null> | null> {
  const measured = await adapter.measureMany(items, { budgetMs });
  if (measured !== null && measured.some((_, index) => hasDeferredFolders(items[index]?.resume))) result.measuredAlone = true;
  return measured;
}

function memberMeasure(result: WalkResult, top: { folder: boolean; uid: number; mode: number }, uid: number | null): TempMemberMeasure {
  const measure = finishWalk(result.state);
  const notPrivate =
    uid === null || top.uid !== uid || (top.folder && (top.mode & 0o022) !== 0) || measure.foreignDirs + measure.openDirs > 0;
  return {
    privateBytes: measure.privateBytes,
    apparentBytes: measure.apparentBytes,
    newestMs: measure.newestMtimeMs === null ? null : Math.floor(measure.newestMtimeMs),
    flags:
      (measure.unreadableDirs + measure.mounts > 0 ? TEMP_MEMBER_FLAGS.unreadable : 0) |
      (measure.datalessFiles + measure.datalessDirs > 0 ? TEMP_MEMBER_FLAGS.dataless : 0) |
      (measure.sharedHardLinks > 0 ? TEMP_MEMBER_FLAGS.sharedHardLinks : 0) |
      (measure.git !== null && (measure.git.atRoot || measure.git.below + measure.git.bare > 0) ? TEMP_MEMBER_FLAGS.checkoutInside : 0) |
      (measure.credentialNames !== null && measure.credentialNames > 0 ? TEMP_MEMBER_FLAGS.credentialNames : 0) |
      (measure.others > 0 ? TEMP_MEMBER_FLAGS.specialInside : 0) |
      (measure.entries > TEMP_MEMBER_ENTRIES_MAX ? TEMP_MEMBER_FLAGS.tooLarge : 0) |
      (notPrivate ? TEMP_MEMBER_FLAGS.notPrivate : 0) |
      (measure.factsUnknown > 0 ? TEMP_MEMBER_FLAGS.factsUnknown : 0),
  };
}

/**
 * Size one batch of due temp members within the time left.
 */
export async function memberMeasureStep(
  input: ScanPassInput,
  deadline: number,
  now: () => number,
  result: ScanPassResult,
): Promise<boolean> {
  const { store, adapter } = input;
  const due = store.dueTempMembers(MEMBER_MEASURE_BATCH);
  if (due.length === 0) return true;
  const walk = readMemberWalk(store);
  const batch: Array<{ member: TempMember; resume: WalkState | null; top: { folder: boolean; uid: number; mode: number } }> = [];
  const checkedAt = now();
  store.transaction(() => {
    for (const member of due) {
      let stat;
      try {
        stat = lstatSync(join(member.root, member.name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          store.markTempMemberGone(member.root, member.name, checkedAt);
          result.gone += 1;
        } else {
          store.storeTempMemberMeasure(member.root, member.name, null, checkedAt);
        }
        continue;
      }
      if (stat.ino !== member.inode) {
        store.storeTempMemberMeasure(member.root, member.name, null, checkedAt);
        continue;
      }
      const resumable =
        walk !== null && walk.root === member.root && walk.name === member.name && walk.inode === member.inode && walk.topMtimeMs === member.topMtimeMs;
      batch.push({ member, resume: resumable ? walk.state : null, top: { folder: stat.isDirectory(), uid: Number(stat.uid), mode: Number(stat.mode) } });
    }
  });
  if (batch.length === 0) {
    store.transaction(() => rollUpGroups(store, adapter, now()));
    return false;
  }
  const measured = await measureItems(
    adapter,
    batch.map((entry) => ({ path: join(entry.member.root, entry.member.name), resume: entry.resume })),
    Math.max(0, deadline - now()),
    result,
  );
  if (measured === null) return true;
  let nextWalk: MemberWalk | null = walk;
  const at = now();
  store.transaction(() => {
    for (let index = 0; index < batch.length; index += 1) {
      const { member, top } = batch[index]!;
      const answer = index < measured.length ? measured[index]! : undefined;
      if (answer === undefined) break;
      if (answer !== null && !answer.done) {
        nextWalk = { v: 1, root: member.root, name: member.name, inode: member.inode, topMtimeMs: member.topMtimeMs, state: answer.state };
        break;
      }
      store.storeTempMemberMeasure(member.root, member.name, answer === null ? null : memberMeasure(answer, top, input.context.uid), at);
      result.measured += 1;
      if (nextWalk !== null && nextWalk.root === member.root && nextWalk.name === member.name) nextWalk = null;
    }
    rollUpGroups(store, adapter, at);
    store.writeState("memberWalk", nextWalk, iso(at));
  });
  return false;
}

/**
 * Size what is due, from the measuring cursor on, one batch within the time left.
 */
export async function measureStep(
  input: ScanPassInput,
  deadline: number,
  now: () => number,
  result: ScanPassResult,
): Promise<boolean> {
  const { store, adapter } = input;
  const state = readMeasure(store);
  const page = store.db
    .prepare(
      "SELECT resource_id FROM resource WHERE gone_at IS NULL AND location_type = 'path' AND resource_id > ? ORDER BY resource_id LIMIT ?",
    )
    .all(state.after ?? "", MEASURE_PAGE) as Array<{ resource_id: string }>;
  if (page.length === 0) {
    store.writeState("measure", { v: 1, after: null, walk: null } satisfies MeasureState, iso(now()));
    return true;
  }

  const batch: Array<{ record: ResourceRecord; due: { inode: number; topMtimeMs: number }; resume: WalkState | null }> = [];
  let examined = state.after;
  let walk = state.walk;
  for (const row of page) {
    const record = store.getResource(row.resource_id);
    const due = record === null ? null : dueStat(record, now());
    if (record !== null && due !== null) {
      const resumable =
        walk !== null && walk.resourceId === record.resourceId && walk.inode === due.inode && walk.topMtimeMs === due.topMtimeMs;
      batch.push({ record, due, resume: resumable ? walk!.state : null });
    }
    examined = row.resource_id;
    if (batch.length >= MEASURE_BATCH) break;
  }

  let after = examined;
  if (batch.length > 0) {
    const items: MeasureItem[] = batch.map((entry) => ({ path: (entry.record.location as { path: string }).path, resume: entry.resume }));
    const measured = await measureItems(adapter, items, Math.max(0, deadline - now()), result);
    if (measured === null) {
      store.writeState("measure", { v: 1, after: null, walk: null } satisfies MeasureState, iso(now()));
      return true;
    }
    const at = now();
    store.transaction(() => {
      for (let index = 0; index < batch.length; index += 1) {
        const entry = batch[index]!;
        const answer = index < measured.length ? measured[index]! : undefined;
        if (answer === undefined || (answer !== null && !answer.done)) {
          if (answer !== undefined && answer !== null) {
            walk = { resourceId: entry.record.resourceId, inode: entry.due.inode, topMtimeMs: entry.due.topMtimeMs, state: answer.state };
          }
          after = index === 0 ? state.after : batch[index - 1]!.record.resourceId;
          return;
        }
        storeMeasure(store, adapter, entry.record, answer, entry.due.topMtimeMs, at);
        result.measured += 1;
        if (walk?.resourceId === entry.record.resourceId) walk = null;
      }
    });
  }
  store.writeState("measure", { v: 1, after, walk } satisfies MeasureState, iso(now()));
  return false;
}
