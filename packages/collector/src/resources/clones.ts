/**
 * Clone groups (ADR 011 decision 4). Items that share blocks are sized and
 * shown as one group: removing one member frees about nothing while another
 * still holds the blocks, so a row in a group says so instead of promising
 * its apparent size. Each member's private bytes is already a floor (the walk
 * counts shared blocks for no one), so a group frees at least the sum of its
 * members' private bytes, and more only once every member is gone.
 *
 * Groups come from the clone ids the measure walk kept (`facts.measure`):
 * two items on one volume that hold a file with the same clone id are in one
 * group, and the relation is transitive. A clone id means nothing across
 * volumes. Pure.
 */
import { createHash } from "node:crypto";
import type { ResourceRecord } from "./store.ts";

export interface CloneMember {
  resourceId: string;
  /** The volume the item is on; null when unknown, which groups with nothing. */
  device: number | null;
  cloneIds: readonly number[];
}

/** The distinct clone ids the measure walk kept for a record. */
export function cloneIdsOf(record: ResourceRecord): number[] {
  const measure = record.facts.measure;
  if (measure === null || typeof measure !== "object") return [];
  const ids = (measure as { cloneIds?: unknown }).cloneIds;
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is number => Number.isSafeInteger(id) && id >= 0))];
}

/** Each grouped member's group id (`clg_` and 32 hex); members alone in their group are absent. */
export function cloneGroups(members: readonly CloneMember[]): Map<string, string> {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let current = id;
    while (current !== root) {
      const next = parent.get(current)!;
      parent.set(current, root);
      current = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  };

  const firstHolder = new Map<string, string>();
  for (const member of members) {
    parent.set(member.resourceId, member.resourceId);
    if (member.device === null) continue;
    for (const cloneId of member.cloneIds) {
      const key = `${member.device}:${cloneId}`;
      const holder = firstHolder.get(key);
      if (holder === undefined) firstHolder.set(key, member.resourceId);
      else union(holder, member.resourceId);
    }
  }

  const byRoot = new Map<string, string[]>();
  for (const member of members) {
    const root = find(member.resourceId);
    const group = byRoot.get(root);
    if (group === undefined) byRoot.set(root, [member.resourceId]);
    else group.push(member.resourceId);
  }

  const out = new Map<string, string>();
  for (const group of byRoot.values()) {
    const ids = [...new Set(group)].sort();
    if (ids.length < 2) continue;
    const groupId = `clg_${createHash("sha256").update(ids.join("\0")).digest("hex").slice(0, 32)}`;
    for (const id of ids) out.set(id, groupId);
  }
  return out;
}
