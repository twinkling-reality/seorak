/**
 * Local ids for the resource ledger. A resource id is `rsc_` plus 32 hex,
 * stable for the same kind and location; a leak id is `leak_` plus 32 hex,
 * stable for the same tool, kind, pattern, and project. Both stay local: the
 * read layer mints opaque external refs from them, like `ses_` and `prj_`.
 */
import { createHash } from "node:crypto";
import type { ResourceKind } from "@seorak/types";
import type { ResourceLocation } from "./model.ts";

function hex32(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

/** One string per location, used for the id and nowhere else. */
export function locationKey(location: ResourceLocation): string {
  switch (location.type) {
    case "path":
      return `path:${location.path}`;
    case "group":
      return `group:${JSON.stringify([location.root, location.pattern])}`;
    case "process":
      return `process:${location.pid}:${location.startedAtMs}`;
    case "port":
      return `port:${location.port}:${location.pid}:${location.startedAtMs}`;
  }
}

export function resourceIdFor(kind: ResourceKind, location: ResourceLocation): string {
  return `rsc_${hex32(["resource", kind, locationKey(location)])}`;
}

export function leakIdFor(input: {
  tool: string;
  kind: ResourceKind;
  pattern: string;
  repoId: string | null;
}): string {
  return `leak_${hex32(["leak", input.tool, input.kind, input.pattern, input.repoId ?? ""])}`;
}
