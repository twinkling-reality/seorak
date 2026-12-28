/**
 * capacity-processes.ts: one `ps` snapshot read for the capacity check (ADR 011
 * decision 6): which session hosts are alive, how much memory each session's
 * process tree holds, and how many stdio MCP servers the open sessions run.
 *
 * Observational only (ADR 008): reads `ps` and never signals any process.
 * Process arguments are held in memory for the length of one read, to name an
 * MCP server; they are never stored, logged, or returned by a read.
 *
 * The MCP matcher is exported for the resource classifier, so both count the
 * same processes as stdio MCP servers.
 */
import { spawnSync } from "node:child_process";
import { programPath } from "./program-path.ts";
import { parseElapsedSeconds, sameProcessInstance } from "./session-pid.ts";

/** The `ps` columns `parseCapacityPsTable` reads. */
export const CAPACITY_PS_COLUMNS = "pid=,ppid=,rss=,etime=,args=";
/**
 * Whole command lines take some room on a machine with many processes. The machine watch
 * gives `ps` the same time (machine-sampling.ts). Where that is too short it stores no
 * sample, and without one there is no verdict, however long this read waits.
 */
export const CAPACITY_PS_LIMITS = { timeoutMs: 3_000, maxBytes: 16 * 1024 * 1024 } as const;

/** One process from the snapshot. `args` stays in memory for this read only. */
export interface CapacityProcessRow {
  pid: number;
  ppid: number;
  rssBytes: number;
  elapsedSeconds: number;
  startedAtMs: number;
  args: string;
}

/** A session's recorded host process (`local_session_pid`). */
export interface CapacitySessionHostBinding {
  sessionId: string;
  pid: number;
  startedAtMs: number;
}

/** Run `ps` for those columns and wait for it on this thread. Null when it fails. */
export function runCapacityPs(): string | null {
  try {
    const result = spawnSync("ps", ["-axo", CAPACITY_PS_COLUMNS], {
      encoding: "utf8",
      timeout: CAPACITY_PS_LIMITS.timeoutMs,
      maxBuffer: CAPACITY_PS_LIMITS.maxBytes,
      env: { ...process.env, PATH: programPath(), LC_ALL: "C" },
    });
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    return result.stdout;
  } catch {
    return null;
  }
}

/** Parse `ps -axo pid=,ppid=,rss=,etime=,args=` (RSS in KiB). Malformed lines are skipped. */
export function parseCapacityPsTable(stdout: string, nowMs: number): CapacityProcessRow[] {
  const rows: CapacityProcessRow[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKiB = Number(match[3]);
    const elapsedSeconds = parseElapsedSeconds(match[4]!);
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(ppid) ||
      !Number.isSafeInteger(rssKiB) ||
      elapsedSeconds === null
    ) {
      continue;
    }
    rows.push({
      pid,
      ppid,
      rssBytes: rssKiB * 1024,
      elapsedSeconds,
      startedAtMs: nowMs - elapsedSeconds * 1_000,
      args: match[5]!.trim(),
    });
  }
  return rows;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "tcsh", "csh"]);

function programName(args: string): string {
  const first = args.trim().split(/\s+/, 1)[0] ?? "";
  const base = first.slice(first.lastIndexOf("/") + 1);
  return base.startsWith("-") ? base.slice(1) : base;
}

/** Whether the process is a shell, judged by its program name (a login shell's `-zsh` included). */
export function isShellProcess(args: string): boolean {
  return SHELLS.has(programName(args));
}

const MCP_TOKEN = /(?:^|[\s/@_.:=-])mcp(?:$|[\s/@_.:=-])/i;

/**
 * Whether the arguments name an MCP server: an `mcp` token (`@playwright/mcp`,
 * `mcp-server-fetch`, `context7-mcp`, `mcp_server_git`) or the protocol's own
 * package scope. Arguments are read, never kept.
 */
export function namesMcpServer(args: string): boolean {
  return MCP_TOKEN.test(args) || args.includes("@modelcontextprotocol/");
}

/** A stdio MCP server outlives the tool calls a host also spawns. */
export const STDIO_MCP_MIN_ELAPSED_SECONDS = 60;

/**
 * A stdio MCP server, structurally: a direct child of a session host that is
 * not a shell (tool calls run through one), has run for at least a minute, and
 * names an MCP server. The server a launcher starts in turn (`npm exec` then
 * `node`) is its grandchild and is the same server, so it is not counted again.
 */
export function isStdioMcpServerProcess(
  process: Pick<CapacityProcessRow, "elapsedSeconds" | "args">,
  parentIsSessionHost: boolean,
): boolean {
  return (
    parentIsSessionHost &&
    process.elapsedSeconds >= STDIO_MCP_MIN_ELAPSED_SECONDS &&
    !isShellProcess(process.args) &&
    namesMcpServer(process.args)
  );
}

/**
 * Each session whose recorded host process is still running: same pid and the
 * same start time, so a reused pid never makes an ended session look alive.
 */
export function liveSessionHosts(
  rows: readonly CapacityProcessRow[],
  bindings: readonly CapacitySessionHostBinding[],
): Map<string, number> {
  const byPid = new Map<number, CapacityProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);
  const hosts = new Map<string, number>();
  for (const binding of bindings) {
    const row = byPid.get(binding.pid);
    if (
      row !== undefined &&
      sameProcessInstance(binding.pid, binding.startedAtMs, row.pid, row.startedAtMs)
    ) {
      hosts.set(binding.sessionId, binding.pid);
    }
  }
  return hosts;
}

function childrenByParent(rows: readonly CapacityProcessRow[]): Map<number, CapacityProcessRow[]> {
  const children = new Map<number, CapacityProcessRow[]>();
  for (const row of rows) {
    if (row.pid === row.ppid) continue;
    const list = children.get(row.ppid);
    if (list === undefined) children.set(row.ppid, [row]);
    else list.push(row);
  }
  return children;
}

/** Resident memory of `rootPid` and every descendant, or null when the root is not running. */
export function treeRssBytes(
  rows: readonly CapacityProcessRow[],
  rootPid: number,
): number | null {
  const root = rows.find((row) => row.pid === rootPid);
  if (root === undefined) return null;
  const children = childrenByParent(rows);
  const seen = new Set<number>([root.pid]);
  const queue = [root];
  let total = 0;
  while (queue.length > 0) {
    const current = queue.pop()!;
    total += current.rssBytes;
    for (const child of children.get(current.pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child);
    }
  }
  return total;
}

/** Stdio MCP servers run by the given live session hosts. */
export function countStdioMcpServers(
  rows: readonly CapacityProcessRow[],
  hostPids: ReadonlySet<number>,
): number {
  let count = 0;
  for (const row of rows) {
    if (isStdioMcpServerProcess(row, hostPids.has(row.ppid))) count += 1;
  }
  return count;
}
