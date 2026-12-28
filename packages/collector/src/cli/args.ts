import { platform } from "node:os";
import { dashboardDeepLink } from "../dashboard.ts";
import { boundedIntOr } from "../env-numbers.ts";
import { DEFAULT_LOCAL_PLANE_PORT } from "../local-plane-defaults.ts";

export interface ParsedArgs {
  command: string;
  extraPositionals: string[];
  flags: Record<string, string | boolean>;
}

export type CommandFlagSpec = {
  boolean?: ReadonlySet<string>;
  value?: ReadonlySet<string>;
  optionalValue?: ReadonlySet<string>;
  /** A flag that does nothing by itself, and the on/off flag that it needs. */
  needs?: Readonly<Record<string, string>>;
};

export const INIT_FLAGS: CommandFlagSpec = {
  boolean: new Set(["no-service", "connect-accounts", "poll-quotas", "resources"]),
  value: new Set(["worker-url", "ingest-key", "read-key"]),
  needs: { "poll-quotas": "connect-accounts" },
};

export const START_FLAGS: CommandFlagSpec = {
  boolean: new Set(["foreground"]),
};

/** `seorak stop` takes no flags; the empty allowlist is intentional. */
export const STOP_FLAGS: CommandFlagSpec = {};

export const SESSION_FLAGS: CommandFlagSpec = {
  boolean: new Set(["once", "json", "no-color"]),
  value: new Set(["days", "worker-url"]),
};

export const OPEN_FLAGS: CommandFlagSpec = {
  boolean: new Set(["print", "no-open"]),
  value: new Set(["worker-url"]),
};

/**
 * The on/off flags of all commands, wherever a command checks them. `parseArgs`
 * runs before the command is known and gives every other flag the word after it,
 * so `ask --deterministic cost` would lose its question. A flag that takes a
 * value in any command does not belong here.
 */
const ON_OFF_FLAGS: ReadonlySet<string> = new Set([
  "all",
  "connect-accounts",
  "connect-all",
  "deterministic",
  "dry-run",
  "foreground",
  "hooks",
  "json",
  "local",
  "no-browser",
  "no-color",
  "no-hooks",
  "no-open",
  "no-service",
  "once",
  "poll",
  "poll-quotas",
  "print",
  "purge",
  "resources",
  "rotate",
  "stdin",
  "strict",
  "strip-hooks",
  "watch",
]);

export function isMac(): boolean {
  return platform() === "darwin";
}

export function validateCommandFlags(
  flags: Record<string, string | boolean>,
  spec: CommandFlagSpec,
  label: string,
): string | null {
  const allowed = new Set<string>([
    ...(spec.boolean ?? []),
    ...(spec.value ?? []),
    ...(spec.optionalValue ?? []),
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

export function flagWithoutPartner(
  flags: Record<string, string | boolean>,
  needs: Readonly<Record<string, string>> = {},
): string | null {
  for (const [name, partner] of Object.entries(needs)) {
    if (flags[name] !== undefined && flags[partner] !== true) {
      return `--${name} does nothing without --${partner}`;
    }
  }
  return null;
}

/**
 * What a command was given and does not read: a word after the first `read`
 * ones, or a flag that is not in its `spec`. It is named, and nothing runs.
 */
export function unreadArgument(
  label: string,
  words: readonly string[],
  read: number,
  flags: Record<string, string | boolean> = {},
  spec: CommandFlagSpec | null = null,
): string | null {
  if (words.length > read) return `unexpected ${label} argument: ${words[read]}`;
  return spec === null ? null : validateCommandFlags(flags, spec, label);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq !== -1) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (!ON_OFF_FLAGS.has(body) && next !== undefined && !next.startsWith("--")) {
      flags[body] = next;
      i++;
    } else {
      flags[body] = true;
    }
  }
  return {
    command: positionals[0] ?? "",
    extraPositionals: positionals.slice(1),
    flags,
  };
}

export function helpRequested(
  argv: string[],
  flags: Record<string, string | boolean>,
): boolean {
  if (flags["help"] !== undefined || flags["h"] !== undefined) return true;
  return argv.includes("-h");
}

export function localPlanePort(): number {
  return boundedIntOr(
    process.env.SEORAK_LOCAL_PLANE_PORT,
    DEFAULT_LOCAL_PLANE_PORT,
    1,
    65_535,
  );
}

export function localPlaneOrigin(): string {
  return `http://127.0.0.1:${localPlanePort()}`;
}

export function localDashboardUrl(): string {
  return `${localPlaneOrigin()}/dashboard`;
}

/** Resolve the dashboard URL: local loopback by default, or remote when --worker-url is passed. */
export function resolveDashboardLink(flags: Record<string, string | boolean>): string {
  if (typeof flags["worker-url"] === "string" && flags["worker-url"].trim().length > 0) {
    return dashboardDeepLink(flags["worker-url"], undefined, localPlanePort());
  }
  return localDashboardUrl();
}
