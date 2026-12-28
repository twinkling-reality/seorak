/**
 * Run a read-only system tool for the resource ledger: an argument array
 * (never a shell string), a minimal environment (a fixed PATH, HOME, and the C
 * locale, plus only the named variables a caller adds, such as git's
 * GIT_OPTIONAL_LOCKS; nothing else of the daemon's is passed on, except its PATH
 * after the fixed one for a caller that asks), a hard
 * deadline, and a byte cap. Resolves null on any failure to start, timeout, or
 * overflow: callers treat null as an unanswered question, never as an empty
 * answer.
 *
 * The tool leads a process group of its own, and the deadline is this
 * module's timer, not the end of the tool's output: at the deadline, or on
 * overflow, the whole group is killed and the call settles at once, even when
 * a child the tool started still holds its output open. Only a tool that is
 * handing over its answer at the deadline may go on for a moment (`atLimit`). An abort of the
 * caller's signal does the same at once. Every group still running when this
 * process exits is killed too, since a group of its own is no longer in the
 * daemon's.
 */
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter } from "node:path";
import { atLimit } from "../../answer-limit.ts";
import { absolutePathFolders, TOOL_PATH } from "../../program-path.ts";

/** The only PATH a ledger tool sees. Which program answers there decides what may be removed. */
export { TOOL_PATH };

export interface CaptureResult {
  status: number | null;
  stdout: string;
  /** The first of what it said of a failure, when it was asked for. */
  stderr?: string;
}

export interface CaptureOptions {
  timeoutMs: number;
  input?: string;
  maxBytes?: number;
  /** Variables added to the minimal environment; they cannot replace PATH or HOME. */
  env?: Readonly<Record<string, string>>;
  /** The folder the tool starts in; this process's own when absent. One that is not there starts nothing. */
  cwd?: string;
  /** Ends the tool like its deadline, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
  /**
   * Search the absolute folders of this process's own PATH after the fixed ones: for a
   * tool that only counts, which some Linux systems keep in none of the four.
   */
  searchOwnPath?: boolean;
  /** Keep stderr too, up to 4 KB: for a tool whose status does not say why it failed. */
  withStderr?: boolean;
  /** Called when the tool, or `cwd`, is not there or may not be run, before null answers. */
  onMissing?: () => void;
  /** Called when the tool had no answer within `timeoutMs`, before null answers. */
  onLimit?: () => void;
}

function ownPath(): string {
  return [TOOL_PATH, ...absolutePathFolders()].join(delimiter);
}

function toolEnvironment(
  extra: Readonly<Record<string, string>> = {},
  path = TOOL_PATH,
): NodeJS.ProcessEnv {
  let home = "/";
  try {
    home = homedir();
  } catch {
    // No home directory: tools that need one fail and resolve null.
  }
  return { ...extra, PATH: path, HOME: home, LC_ALL: "C", LANG: "C" };
}

/** Process groups of tools still running, each led by its tool's pid. */
const liveGroups = new Set<number>();

/** How many tool groups are running now. */
export function liveToolGroupCount(): number {
  return liveGroups.size;
}

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Kill every tool group still running; this process's exit runs it. */
export function killLiveToolGroups(): void {
  for (const pid of liveGroups) {
    liveGroups.delete(pid);
    killGroup(pid);
  }
}

process.on("exit", killLiveToolGroups);

export function runCapture(
  file: string,
  args: readonly string[],
  options: CaptureOptions,
): Promise<CaptureResult | null> {
  return new Promise((resolve) => {
    const { signal: stop } = options;
    if (stop?.aborted) {
      resolve(null);
      return;
    }
    let settled = false;
    let cancelLimit = () => {};
    let group: number | null = null;
    const settle = (value: CaptureResult | null) => {
      if (settled) return;
      settled = true;
      cancelLimit();
      stop?.removeEventListener("abort", abandon);
      if (group !== null) liveGroups.delete(group);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, [...args], {
        stdio: ["pipe", "pipe", options.withStderr ? "pipe" : "ignore"],
        detached: true,
        env: toolEnvironment(options.env, options.searchOwnPath ? ownPath() : TOOL_PATH),
        cwd: options.cwd,
      });
    } catch {
      resolve(null);
      return;
    }
    if (typeof child.pid === "number") {
      group = child.pid;
      liveGroups.add(group);
    }
    /** Kill the tool and everything it started, stop reading, and answer null. */
    const abandon = () => {
      if (settled) return;
      if (group !== null && liveGroups.has(group)) killGroup(group);
      child.stdout?.destroy();
      child.stderr?.destroy();
      settle(null);
    };
    stop?.addEventListener("abort", abandon);
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflow = false;
    cancelLimit = atLimit(Math.max(1, Math.floor(options.timeoutMs)), () => bytes, () => {
      options.onLimit?.();
      abandon();
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (overflow) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        overflow = true;
        chunks.length = 0;
        abandon();
        return;
      }
      chunks.push(chunk);
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(0, 4_096);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "EACCES") options.onMissing?.();
      abandon();
    });
    child.on("close", (status, signal) => {
      if (overflow || signal !== null) {
        settle(null);
        return;
      }
      const stdout = Buffer.concat(chunks).toString("utf8");
      settle(options.withStderr ? { status, stdout, stderr } : { status, stdout });
    });
    child.stdin?.on("error", () => {
      // A tool that exits before reading its input is reported by "close".
    });
    child.stdin?.end(options.input ?? "");
  });
}
