/**
 * The process table for the resource ledger: pid, parent, user, resident
 * memory, start time, a sanitized command descriptor, and two flags judged
 * from the arguments while they are in memory: whether it is a shell, and
 * whether it is a stdio MCP server by the capacity check's own matcher, so
 * both count the same processes. Raw arguments are then dropped (ADR 009).
 */
import { isShellProcess, isStdioMcpServerProcess } from "../../capacity-processes.ts";
import { sanitizeProcessCommand } from "../../process-sanitizer.ts";
import { parseElapsedSeconds } from "../../session-pid.ts";
import { runCapture } from "./exec.ts";
import type { ProcessRecord, SessionHostsQuestion } from "./types.ts";

/** Parse `ps -axo pid=,ucomm=` (ucomm can hold spaces, so it is last). */
export function parsePsNames(stdout: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match === null) continue;
    const name = match[2]!.trim();
    if (name.length > 0) names.set(Number(match[1]), name);
  }
  return names;
}

/**
 * Parse `ps -axo pid=,ppid=,uid=,rss=,etime=,args=`. Once every row is read,
 * `sessionHosts` is asked, once, which of them are live session hosts; only a
 * direct child of one is then marked a stdio MCP server. Without it no
 * process is one.
 */
export function parsePsTable(
  stdout: string,
  namesByPid: ReadonlyMap<number, string>,
  nowMs: number,
  sessionHosts: SessionHostsQuestion = () => new Set(),
): ProcessRecord[] {
  const rows: ProcessRecord[] = [];
  // Whether each row is shaped as a stdio MCP server, its parent aside: judged here, while the arguments are in memory.
  const serverShaped: boolean[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([0-9:-]+)\s+(.*)$/.exec(line);
    if (match === null) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const uid = Number(match[3]);
    const rssKiB = Number(match[4]);
    const elapsed = parseElapsedSeconds(match[5]!);
    if (!Number.isSafeInteger(pid) || pid <= 0 || elapsed === null) continue;
    const args = match[6] ?? "";
    rows.push({
      pid,
      ppid,
      uid,
      startedAtMs: Math.max(0, nowMs - elapsed * 1_000),
      command: sanitizeProcessCommand(namesByPid.get(pid) ?? "", args),
      rssBytes: Math.round(rssKiB * 1024),
      shell: isShellProcess(args),
      stdioMcpServer: false,
    });
    serverShaped.push(isStdioMcpServerProcess({ elapsedSeconds: elapsed, args }, true));
  }
  // The matcher's parent test is a conjunct of its own, so this is the matcher's answer with the parent asked of the hosts.
  const hosts = sessionHosts(rows);
  rows.forEach((row, index) => {
    if (serverShaped[index] === true && hosts.has(row.ppid)) row.stdioMcpServer = true;
  });
  return rows;
}

/**
 * Read the process table, or only `pids` when given. Null when `ps` cannot
 * run; an empty `pids` list is an empty table without running anything, and
 * asks `sessionHosts` nothing.
 */
export async function readProcessTable(
  timeoutMs: number,
  nowMs: number,
  pids?: readonly number[],
  sessionHosts?: SessionHostsQuestion,
  signal?: AbortSignal,
): Promise<ProcessRecord[] | null> {
  if (pids !== undefined && pids.length === 0) return [];
  const select = pids === undefined ? ["-ax"] : ["-p", pids.join(",")];
  const [names, table] = await Promise.all([
    runCapture("ps", [...select, "-o", "pid=,ucomm="], { timeoutMs, maxBytes: 8 * 1024 * 1024, signal }),
    runCapture("ps", [...select, "-o", "pid=,ppid=,uid=,rss=,etime=,args="], {
      timeoutMs,
      maxBytes: 32 * 1024 * 1024,
      signal,
    }),
  ]);
  // `ps -p` exits 1 when none of the pids is alive; its (empty) table still stands.
  const ok = (result: { status: number | null } | null) =>
    result !== null && (result.status === 0 || (pids !== undefined && result.status === 1));
  if (!ok(table)) return null;
  return parsePsTable(
    table!.stdout,
    ok(names) ? parsePsNames(names!.stdout) : new Map(),
    nowMs,
    sessionHosts,
  );
}
