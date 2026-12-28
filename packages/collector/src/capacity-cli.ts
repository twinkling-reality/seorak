/**
 * `seorak capacity [--requested <1..32>] [--json]`: read-only capacity advice
 * for agents, orchestrators, and developers (ADR 011 section 6).
 *
 * Writes, creates, removes, and signals nothing. Backed by `queryLocalCapacity`
 * in `local-resource-queries.ts`, matching `GET /api/v1/capacity` and MCP
 * `capacity_check`. Agents and scripts may run it without a TTY and regardless
 * of agent environment variables or `SEORAK_ACTIONS`.
 *
 * Loaded lazily by `cli.ts` via `import("./capacity-cli.ts")`.
 */

import {
  CAPACITY_REQUEST_LIMITS,
  formatBytes,
  type CapacityReason,
  type CapacityReading,
  type LocalCapacityDto,
} from "@seorak/types";
import { LOCAL_OWNER_RESOURCE_READER, queryLocalCapacity } from "./local-resource-queries.ts";
import { collectorDir } from "./paths.ts";

const DECIMAL_INTEGER = /^\d+$/;

/** Plain-English explanation for every `CapacityReason` code. */
export const CAPACITY_REASON_WORDS: Readonly<Record<CapacityReason, string>> = {
  memory_pressure_warn: "memory pressure is elevated (warn)",
  memory_pressure_critical: "memory pressure is critical",
  memory_below_reserve: "available memory is below the reserve",
  swap_growing: "swap usage is growing rapidly",
  swap_high: "swap usage is above half of total swap",
  load_past_cores: "1-minute CPU load is past the core cap",
  sustained_saturation: "CPU has been saturated for over half of the last 15 minutes",
  disk_below_floor: "free disk space is below the safety floor",
  idle_sessions_holding_memory: "idle sessions are holding memory (close idle sessions in their host app)",
  mcp_servers_per_session: "stdio MCP servers are running per open session (move user-scope stdio MCP servers to project scope)",
  unobserved: "machine observation is incomplete or stale",
};

export interface CapacityCliDeps {
  /** Explicit state directory override for tests; when omitted, calls `resolveDirectory()`. */
  directory?: string;
  /** Directory resolver; defaults to `collectorDir`. */
  resolveDirectory?: () => string;
  /** Capacity query; defaults to `queryLocalCapacity(LOCAL_OWNER_RESOURCE_READER, ...)`. */
  queryCapacity?: (sessions: number, directory: string) => LocalCapacityDto;
  out: (text: string) => void;
  err: (text: string) => void;
}

type Flags = Readonly<Record<string, string | boolean>>;

function defaultDeps(): CapacityCliDeps {
  return {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  };
}

/** Parse `--requested <1..32>` strictly as an unsigned base-10 integer within contract bounds. */
export function parseRequestedSessions(raw: string): number | null {
  if (!DECIMAL_INTEGER.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < CAPACITY_REQUEST_LIMITS.min ||
    parsed > CAPACITY_REQUEST_LIMITS.max
  ) {
    return null;
  }
  return parsed;
}

/** Exit 0 for any valid `CapacityReading` (advice); exit 1 when unavailable. */
export function capacityExitCode(dto: LocalCapacityDto): number {
  return dto.reading === null ? 1 : 0;
}

function pluralSessions(count: number): string {
  return `${count} ${count === 1 ? "session" : "sessions"}`;
}

function formatOptionalBytes(bytes: number | null): string {
  return bytes === null ? "unmeasured" : formatBytes(bytes);
}

function formatSwapGrowth(growthBytesPerMinute: number | null): string {
  if (growthBytesPerMinute === null || !Number.isFinite(growthBytesPerMinute)) {
    return "unmeasured";
  }
  if (growthBytesPerMinute < 0) {
    return `-${formatBytes(-growthBytesPerMinute)}/min`;
  }
  return `+${formatBytes(growthBytesPerMinute)}/min`;
}

function formatReason(reason: CapacityReason, reading: CapacityReading): string {
  const base = Object.hasOwn(CAPACITY_REASON_WORDS, reason)
    ? CAPACITY_REASON_WORDS[reason]
    : reason;
  if (
    reason === "idle_sessions_holding_memory" &&
    reading.sessions.idleHeldMemoryBytes !== null &&
    reading.sessions.idleHeldMemoryBytes > 0
  ) {
    return `${base} (${formatBytes(reading.sessions.idleHeldMemoryBytes)} held)`;
  }
  return base;
}

/** Render a `LocalCapacityDto` as a plain, content-free terminal summary. */
export function formatCapacity(dto: LocalCapacityDto): string {
  if (dto.reading === null) {
    return `seorak capacity: unavailable (${dto.availability.reason ?? "unknown"})\n`;
  }
  const reading = dto.reading;
  const lines: string[] = [];

  if (reading.verdict === "unknown" || reading.allowedNow === null) {
    lines.push(
      `seorak capacity: unknown (asked about ${pluralSessions(reading.requested)}; observation is stale or incomplete)`,
    );
  } else {
    const binding = reading.binding === null ? "" : `; binding: ${reading.binding}`;
    lines.push(
      `seorak capacity: ${reading.verdict} (${reading.allowedNow} of ${pluralSessions(reading.requested)} fit now${binding})`,
    );
  }

  if (reading.reasons.length > 0) {
    lines.push("  reasons:");
    for (const reason of reading.reasons) {
      lines.push(`    - ${formatReason(reason, reading)}`);
    }
  }

  const memTotal =
    reading.memory.totalBytes > 0 ? formatBytes(reading.memory.totalBytes) : "unmeasured";
  const memAvailable = formatOptionalBytes(reading.memory.availableBytes);
  const memCompressed = formatOptionalBytes(reading.memory.compressedBytes);
  const memPressure = reading.memory.pressure ?? "unmeasured";
  lines.push(
    `  memory: ${memAvailable} available of ${memTotal} (compressed ${memCompressed}, pressure ${memPressure})`,
  );

  const swapUsed = formatOptionalBytes(reading.swap.usedBytes);
  const swapTotal = formatOptionalBytes(reading.swap.totalBytes);
  const swapGrowth = formatSwapGrowth(reading.swap.growthBytesPerMinute);
  lines.push(`  swap: ${swapUsed} of ${swapTotal} (${swapGrowth})`);

  const load = reading.cpu.load1m === null ? "unmeasured" : reading.cpu.load1m.toFixed(2);
  const cores =
    reading.cpu.logicalCores > 0 ? `${reading.cpu.logicalCores} cores` : "unmeasured cores";
  const saturated =
    reading.cpu.saturatedSecondsLast15m === null
      ? "unmeasured"
      : `${reading.cpu.saturatedSecondsLast15m}s in 15m`;
  lines.push(`  cpu: load ${load} across ${cores} (saturated ${saturated})`);

  const diskFree = formatOptionalBytes(reading.disk.volumeFreeBytes);
  const diskTotal = formatOptionalBytes(reading.disk.volumeTotalBytes);
  const diskReclaimable = formatOptionalBytes(reading.disk.reclaimableSafeBytes);
  lines.push(`  disk: ${diskFree} free of ${diskTotal} (reclaimable safe ${diskReclaimable})`);

  const idleHeld = formatOptionalBytes(reading.sessions.idleHeldMemoryBytes);
  const perSession = formatOptionalBytes(reading.sessions.perSessionMemoryBytes);
  // The count has no null: without `ps` it is 0, and then nothing was observed.
  const mcpServers =
    reading.observedAt === null && reading.sessions.mcpServers === 0
      ? "unmeasured"
      : String(reading.sessions.mcpServers);
  lines.push(
    `  sessions: ${reading.sessions.live} live, ${reading.sessions.idle} idle (${idleHeld} held), ${mcpServers} stdio MCP, median ${perSession}/session`,
  );

  const observed = reading.observedAt ?? "never";
  const freshness = reading.stale ? "stale" : "fresh";
  lines.push(`  observed: ${observed} (${freshness})`);

  return `${lines.join("\n")}\n`;
}

function formatDirectoryError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (typeof code === "string" && code.length > 0) {
      return `SEORAK_DIR could not be read (${code})`;
    }
    if (error.message.trim().length > 0) {
      return error.message;
    }
  }
  return "invalid SEORAK_DIR";
}

/** Run `seorak capacity [--requested <1..32>] [--json]`. */
export function cmdCapacity(
  extraPositionals: readonly string[],
  flags: Flags,
  deps: CapacityCliDeps = defaultDeps(),
): number {
  if (extraPositionals.length > 0) {
    deps.err(`✘ unexpected capacity argument: ${extraPositionals[0]}\n`);
    return 1;
  }

  for (const [name, value] of Object.entries(flags)) {
    if (name === "json") {
      if (value !== true) {
        deps.err("✘ --json does not take a value\n");
        return 1;
      }
    } else if (name === "requested") {
      if (typeof value !== "string") {
        deps.err("✘ --requested requires a value\n");
        return 1;
      }
    } else {
      deps.err(`✘ unknown capacity flag: --${name}\n`);
      return 1;
    }
  }

  let sessions: number = CAPACITY_REQUEST_LIMITS.default;
  if (typeof flags.requested === "string") {
    const parsed = parseRequestedSessions(flags.requested);
    if (parsed === null) {
      deps.err(
        `✘ --requested must be an integer from ${CAPACITY_REQUEST_LIMITS.min} to ${CAPACITY_REQUEST_LIMITS.max}\n`,
      );
      return 1;
    }
    sessions = parsed;
  }

  let directory: string;
  try {
    directory = deps.directory ?? (deps.resolveDirectory ?? collectorDir)();
  } catch (error) {
    deps.err(`✘ capacity: ${formatDirectoryError(error)}\n`);
    return 1;
  }

  const query =
    deps.queryCapacity ??
    ((requested: number, dir: string) =>
      queryLocalCapacity(LOCAL_OWNER_RESOURCE_READER, { sessions: requested }, { directory: dir }));
  const dto = query(sessions, directory);

  if (flags.json === true) {
    deps.out(`${JSON.stringify(dto, null, 2)}\n`);
  } else {
    deps.out(formatCapacity(dto));
  }
  return capacityExitCode(dto);
}
