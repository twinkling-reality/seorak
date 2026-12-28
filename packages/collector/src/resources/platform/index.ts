/**
 * The platform adapter for this machine, or null where Seorak has none: the
 * scanner then measures nothing and says so (ADR 011 decision 5).
 */
import { createDarwinAdapter } from "./darwin.ts";
import { createLinuxAdapter } from "./linux.ts";
import type { PlatformAdapter } from "./types.ts";

export type { PlatformAdapter } from "./types.ts";

/** `signal` ends each tool the adapter has running, and starts none once it has aborted. */
export function platformAdapter(platform: NodeJS.Platform = process.platform, signal?: AbortSignal): PlatformAdapter | null {
  if (platform === "darwin") return createDarwinAdapter({ signal });
  if (platform === "linux") return createLinuxAdapter({ signal });
  return null;
}
