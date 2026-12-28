/**
 * Shared CLI flag validation and receipt helpers for agent-facing collector
 * subcommands.
 */
import type { RunVerificationReceipt, VerifyBlockingReason } from "@seorak/types";
import { flagWithoutPartner } from "../cli/args.ts";
import {
  evaluateVerifyHandoffReadiness,
  unobservedResourceReadiness,
} from "../local-resource-readiness.ts";


export type FlagSpec = {
  boolean?: ReadonlySet<string>;
  value?: ReadonlySet<string>;
  /** A flag that does nothing by itself, and the on/off flag that it needs. */
  needs?: Readonly<Record<string, string>>;
};

export const PREFLIGHT_FLAGS: FlagSpec = {
  boolean: new Set(["json", "strict"]),
  value: new Set(["cwd"]),
};

export const VERIFY_FLAGS: FlagSpec = {
  boolean: new Set(["json", "strict"]),
  value: new Set(["session", "cwd", "diff-file"]),
};

export const SCOREBOARD_FLAGS: FlagSpec = {
  boolean: new Set(["json", "all"]),
  value: new Set(["days", "cwd"]),
};

export const FLEET_FLAGS: FlagSpec = {
  boolean: new Set(["json", "all", "watch"]),
  value: new Set(["cwd", "interval"]),
  needs: { interval: "watch" },
};

export const EMIT_FLAGS: FlagSpec = {
  boolean: new Set(["stdin", "local", "json"]),
  value: new Set(["file", "event", "url", "device-id", "cwd"]),
};

export function validateFlags(
  flags: Record<string, string | boolean>,
  spec: FlagSpec,
  label: string,
): string | null {
  const allowed = new Set<string>([
    ...(spec.boolean ?? []),
    ...(spec.value ?? []),
  ]);
  for (const [name, value] of Object.entries(flags)) {
    if (!allowed.has(name)) return `unknown ${label} flag: --${name}`;
    if (spec.boolean?.has(name) && value !== true) {
      return `--${name} does not take a value`;
    }
    if (spec.value?.has(name) && typeof value !== "string") {
      return `--${name} requires a value`;
    }
  }
  return flagWithoutPartner(flags, spec.needs);
}

/**
 * Canonical content-free blocking reasons for a `RunVerificationReceipt`
 * alone (delegates to `evaluateVerifyHandoffReadiness` with unobserved local
 * resources; `edit_thrash` is classified as an advisory reason).
 */
export function blockingReasonsForReceipt(
  receipt: RunVerificationReceipt,
): VerifyBlockingReason[] {
  return [
    ...evaluateVerifyHandoffReadiness(receipt, unobservedResourceReadiness())
      .blockingReasons,
  ];
}

