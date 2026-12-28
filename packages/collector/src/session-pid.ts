/**
 * session-pid.ts: process start-time parsing, PID-reuse-safe identity comparison,
 * and hook ancestor resolution for joining logged sessions to OS process trees.
 *
 * Observational only (ADR 008): inspects `process.ppid` and `ps` metadata to
 * bind a session to its host agent PID; never signals, throttles, or modifies
 * any process.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { programPath } from "./program-path.ts";

export interface ProcessInstanceIdentity {
  pid: number;
  startedAtMs: number;
}

/**
 * Tolerance window when matching `nowMs - etimeSeconds * 1000` across ticks.
 * `ps -o etime=` has 1-second resolution, so consecutive reads of the same
 * process stay within ~2 seconds while OS PID wrap-around across hours or days
 * lands tens of thousands of milliseconds apart.
 */
export const PID_START_TOLERANCE_MS = 15_000;

const PS_SINGLE_TIMEOUT_MS = 500;
/** After a question `ps` did not answer, for this long no other one is asked. */
const PS_UNANSWERED_PAUSE_MS = 1_000;
const MAX_ANCESTOR_HOPS = 5;
const TRANSIENT_SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

/**
 * Parse `ps -o etime=` output (`[[dd-]hh:]mm:ss` or `ss`) into whole elapsed
 * seconds, or null when malformed. Locale-independent under `LC_ALL=C`.
 */
export function parseElapsedSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const dayMatch = /^(\d+)-(\d{1,2}):(\d{2}):(\d{2})$/.exec(trimmed);
  if (dayMatch !== null) {
    const days = Number(dayMatch[1]);
    const hours = Number(dayMatch[2]);
    const minutes = Number(dayMatch[3]);
    const seconds = Number(dayMatch[4]);
    if (hours >= 24 || minutes >= 60 || seconds >= 60) return null;
    return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
  }

  const hourMatch = /^(\d+):(\d{2}):(\d{2})$/.exec(trimmed);
  if (hourMatch !== null) {
    const hours = Number(hourMatch[1]);
    const minutes = Number(hourMatch[2]);
    const seconds = Number(hourMatch[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    return hours * 3_600 + minutes * 60 + seconds;
  }

  const minMatch = /^(\d+):(\d{2})$/.exec(trimmed);
  if (minMatch !== null) {
    const minutes = Number(minMatch[1]);
    const seconds = Number(minMatch[2]);
    if (seconds >= 60) return null;
    return minutes * 60 + seconds;
  }

  if (/^\d+$/.test(trimmed)) {
    return Number(trimmed);
  }

  return null;
}

/** Whether two `(pid, startedAtMs)` observations refer to the same process instance. */
export function sameProcessInstance(
  pidA: number,
  startedAtMsA: number,
  pidB: number,
  startedAtMsB: number,
): boolean {
  if (!Number.isSafeInteger(pidA) || pidA <= 1) return false;
  if (pidA !== pidB) return false;
  if (!Number.isFinite(startedAtMsA) || !Number.isFinite(startedAtMsB)) return false;
  return Math.abs(startedAtMsA - startedAtMsB) <= PID_START_TOLERANCE_MS;
}

export interface PsAncestorRow {
  pid: number;
  ppid: number;
  elapsedSeconds: number;
  args: string;
}

export type QueryPsPid = (pid: number) => PsAncestorRow | null;

function defaultQueryPsPid(pid: number): PsAncestorRow | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const result = spawnSync(
      "ps",
      // Without -ww the line ends where a terminal of this width would, before the program's name.
      ["-ww", "-o", "pid=,ppid=,etime=,args=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: PS_SINGLE_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024,
        env: { ...process.env, PATH: programPath(), LC_ALL: "C" },
      },
    );
    if (result.status !== 0 || typeof result.stdout !== "string") return null;
    const line = result.stdout.trim().split(/\r?\n/)[0];
    if (!line) return null;
    return parseSinglePsAncestorLine(line);
  } catch {
    return null;
  }
}

export function parseSinglePsAncestorLine(line: string): PsAncestorRow | null {
  const match = /^\s*(\d+)\s+(\d+)\s+([0-9:-]+)\s+(.+)$/.exec(line);
  if (match === null) return null;
  const pid = Number(match[1]);
  const ppid = Number(match[2]);
  const elapsedSeconds = parseElapsedSeconds(match[3]!);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (!Number.isSafeInteger(ppid) || ppid < 0) return null;
  if (elapsedSeconds === null) return null;
  return {
    pid,
    ppid,
    elapsedSeconds,
    args: match[4]!,
  };
}

/**
 * Whether this number belongs to a thread, not to a process. Linux gives threads numbers from
 * the same range, and a signal 0 finds those too. False where there is no `/proc`, or the
 * one of another container, whose numbers are not the ones a signal finds.
 */
function isThread(pid: number): boolean {
  try {
    if (readlinkSync("/proc/self") !== String(process.pid)) return false;
    const group = /^Tgid:\s*(\d+)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return group !== null && Number(group[1]) !== pid;
  } catch {
    return false;
  }
}

/** Every process that owns a lease runs a Seorak script with Node. */
function mayOwnALease(args: string): boolean {
  return /node|seorak/i.test(args) || args.includes(basename(process.execPath));
}

/**
 * Tells whether the system gave a pid to somebody else after a moment, when its owner still
 * lived: to a thread, or to a process that started later and is no Node process. The start
 * alone does not tell. Linux counts it back from the present, so a clock that is put forward
 * makes a living owner look younger than the file it wrote.
 *
 * False when it cannot be known, because `ps` is missing, slow, or not allowed to see that
 * process. A start is kept, so a wait that asks many times a second runs `ps` once for a pid.
 * A process that asks about its own pid needs no `ps`, and pid 1 in a container has no other
 * way to know.
 */
export function pidReuseReader(
  ask: QueryPsPid = defaultQueryPsPid,
): (pid: number, atMs: number) => boolean {
  const known = new Map<number, number>([[process.pid, performance.timeOrigin]]);
  let askAgainAt = 0;
  return (pid, atMs) => {
    let startedAtMs = known.get(pid);
    if (startedAtMs === undefined) {
      if (isThread(pid)) return true;
      // The earlier of two clocks, as one of them can be set while a purge waits.
      const nowMs = Math.min(Date.now(), performance.timeOrigin + performance.now());
      if (performance.now() < askAgainAt) return false;
      const row = ask(pid);
      if (row?.pid !== pid) {
        askAgainAt = performance.now() + PS_UNANSWERED_PAUSE_MS;
        return false;
      }
      startedAtMs = mayOwnALease(row.args) ? 0 : nowMs - row.elapsedSeconds * 1_000;
      known.set(pid, startedAtMs);
    }
    return startedAtMs > atMs + PID_START_TOLERANCE_MS;
  };
}

function executableBase(rawArgs: string): string {
  const firstToken = rawArgs.trim().split(/\s+/, 1)[0] ?? "";
  const slash = Math.max(firstToken.lastIndexOf("/"), firstToken.lastIndexOf("\\"));
  const base = slash === -1 ? firstToken : firstToken.slice(slash + 1);
  return base.replace(/^-/, "").replace(/\.exe$/i, "").toLowerCase();
}

/**
 * True when a hook's immediate parent is a transient POSIX shell wrapper
 * (`/bin/sh -c "... hook-session-start.mjs --seorak-hook-path=..."`) spawned by
 * the host agent to execute the hook command, rather than the host agent itself.
 */
export function isTransientHookShellWrapper(rawArgs: string): boolean {
  const base = executableBase(rawArgs);
  if (!TRANSIENT_SHELLS.has(base)) return false;
  return (
    rawArgs.includes("--seorak-hook-path=") ||
    /(?:^|\s)-c(?:\s|$)/.test(rawArgs.slice(0, 256))
  );
}

/**
 * Walk upward from a hook process's `process.ppid`, stepping past any transient
 * `-c` hook shell wrapper to locate the persistent host agent process.
 */
export function resolveHookHostAgentPid(options: {
  ppid?: number;
  nowMs?: number;
  queryPid?: QueryPsPid;
} = {}): ProcessInstanceIdentity | null {
  const initialPpid = options.ppid ?? process.ppid;
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isSafeInteger(initialPpid) || initialPpid <= 1) return null;

  const queryPid = options.queryPid ?? defaultQueryPsPid;
  let cursorPid = initialPpid;
  let resolved: ProcessInstanceIdentity | null = null;
  const visited = new Set<number>();

  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (cursorPid <= 1 || visited.has(cursorPid)) break;
    visited.add(cursorPid);

    const row = queryPid(cursorPid);
    if (row === null) {
      // If `ps` is unavailable on the first hop, fall back to `ppid` at `nowMs`
      // rather than dropping attribution outright; if we already stepped to a
      // parent from a shell row, record that parent at `nowMs`.
      return resolved ?? { pid: cursorPid, startedAtMs: nowMs };
    }

    const startedAtMs = Math.max(0, nowMs - row.elapsedSeconds * 1_000);
    resolved = { pid: row.pid, startedAtMs };

    if (isTransientHookShellWrapper(row.args) && row.ppid > 1) {
      cursorPid = row.ppid;
      resolved = null;
      continue;
    }
    break;
  }

  return resolved;
}
