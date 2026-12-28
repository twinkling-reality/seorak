/**
 * The resource ledger's local model (ADR 011 decision 2): where a resource is,
 * how its size was measured, and which project layer it is drawn in. Locations
 * are local only and never leave this machine; reads carry labels instead.
 */
import type { ResourceKind, ResourceLayer, ResourceScope } from "@seorak/types";

/**
 * Where a resource is: a path, a temp group (the top-level entries of a temp
 * root that one catalog pattern matches, or, with a null pattern, those no
 * pattern matches), a process instance, or a port held by one.
 */
export type ResourceLocation =
  | { type: "path"; path: string }
  | { type: "group"; root: string; pattern: string | null }
  | { type: "process"; pid: number; startedAtMs: number }
  | { type: "port"; port: number; pid: number; startedAtMs: number };

export const RESOURCE_LOCATION_TYPES = ["path", "group", "process", "port"] as const;

/**
 * How `bytes.private` was measured. `apfs_private`: the darwin adapter's
 * private-size read with hard links counted once. `allocated_unshared`: the
 * linux adapter's allocated bytes of files whose links all sit inside the item.
 * `rss`: resident memory of a process.
 */
export const RESOURCE_BYTES_BASES = ["apfs_private", "allocated_unshared", "rss"] as const;
export type ResourceBytesBasis = (typeof RESOURCE_BYTES_BASES)[number];

/** Decision 9: sediment, surface, water, or the machine group. */
export function layerFor(kind: ResourceKind, scope: ResourceScope): ResourceLayer | null {
  switch (kind) {
    case "dependencies":
    case "build_output":
      return "sediment";
    case "worktree":
      return "surface";
    case "agent_data":
      return scope === "project" ? "surface" : "machine";
    case "temp_dir":
      return "water";
    case "cache":
      return "machine";
    case "process":
    case "port":
    case "mcp_server":
      return null;
  }
}
