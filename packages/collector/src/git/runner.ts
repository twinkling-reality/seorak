/**
 * git/runner.ts: the collector's general guarded git reader. It is not the
 * only code that spawns git: the boundary gate's acceptance file names each
 * function in `src` it finds spawning git (`gitSpawners`), and
 * `sdk/seorak-ingest.ts` spawns its own.
 *
 * EVERY git invocation is GUARDED: it runs with a bounded timeout and is
 * wrapped so a missing git binary, a non-repo cwd, or a hung process can never
 * throw out of this layer. Two readers, because the two questions are different:
 * `git()` wants stdout and collapses every failure to null; `runGitStatus()` wants
 * the EXIT CODE and keeps "git answered 1" distinct from "git could not be
 * consulted", which is the distinction every ancestry check depends on.
 *
 * Every git read made through this module is fail-soft and time-bounded.
 */
import { execFile, spawnSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { atLimit, NoAnswer } from "../answer-limit.ts";
import { programPath } from "../program-path.ts";
import { pastHangUps, startPastHangUps } from "./hang-up.ts";

/** How long a git call may take, unless an awaited one is given more. Then git is told to
 *  stop. A synchronous call holds its thread until git is gone: that of a hook or a command,
 *  or that of the daemon, which also gives every answer. */
const GIT_TIMEOUT_MS = 2_000;
/** How long an awaited read of a history may take, which keeps nobody waiting. */
export const GIT_HISTORY_TIMEOUT_MS = 30_000;
const GIT_MAX_BYTES = 16 * 1024 * 1024;

/** The empty tree's name in a SHA-1 repository; attributes read from it are empty. */
export const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** And in a SHA-256 repository. */
export const EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";

const HARDENED_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "none",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null/grafts",
  // The configuration of every call, by environment: `git diff` would end in a write of the
  // index, which takes the lock a live session needs and runs the `post-index-change` hook,
  // and `git log` can be configured to check signatures with a program of the repository's.
  GIT_CONFIG_COUNT: "3",
  GIT_CONFIG_KEY_0: "core.hooksPath",
  GIT_CONFIG_VALUE_0: "/dev/null",
  GIT_CONFIG_KEY_1: "log.showSignature",
  GIT_CONFIG_VALUE_1: "false",
  GIT_CONFIG_KEY_2: "diff.autoRefreshIndex",
  GIT_CONFIG_VALUE_2: "false",
};

/**
 * Every git call below promises to answer about `cwd`. `GIT_DIR`,
 * `GIT_WORK_TREE`, `GIT_INDEX_FILE` and `GIT_CONFIG_*` BEAT `cwd`, and git
 * exports them into every hook it runs - so a collector reading a repository
 * from inside one would silently answer about the hook's repository instead.
 * The failure is not an error: it is a confident wrong number, which for a tool
 * that reports commit counts is the worst shape available.
 *
 * The whole `GIT_*` namespace goes rather than a list of names, hardened
 * safety flags are applied next, and caller overrides are applied last.
 */
function gitEnvironment(
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (name.startsWith("GIT_")) delete environment[name];
  }
  return { ...environment, PATH: programPath(), ...HARDENED_GIT_ENV, ...overrides };
}

/**
 * What a call of git came to. It was "silent" when it ran out of time, was ended or never
 * started, and that is no answer to anybody. It was "cut" when it said more than is read: no
 * answer for who counts what it says, and for who asks in every sweep the one there is, as it
 * would be as long the next time.
 */
export type GitOutcome = "answered" | "cut" | "silent";

/** The outcome of a git by how Node says it ended. This is the one place that tells them apart. */
export function gitOutcome(
  error: Error | null | undefined,
  status: number | null | undefined,
): GitOutcome {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (code === "ENOBUFS" || code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "cut";
  // An awaited git that says no is an error to Node too, with the exit status for a code.
  if (typeof code === "number") return "answered";
  // It ended by itself before it had read all that it was given, and what it said stands.
  if (code === "EPIPE" && typeof status === "number") return "answered";
  return !error && typeof status === "number" ? "answered" : "silent";
}

/** How many synchronous calls below had no whole answer. */
let unanswered = 0;
/** The awaited calls that had none. */
const unansweredCalls = new WeakSet<Promise<string | null>>();

/**
 * What `read` makes of the answers of git, or null when one of them never came. `git` gives
 * null for that as for "no", and a count or a state that takes it for "no" is made up. `read`
 * asks without `stop`. That null is for the caller to act on: a call around this one does not hear
 * of the silence.
 */
export function ifGitAnswers<T>(read: () => T): T | null {
  const before = unanswered;
  const result = read();
  if (unanswered === before) return result;
  unanswered = before;
  return null;
}

/** `ifGitAnswers` for steps, in both of their forms. */
export function* ifStepsAnswered<T>(steps: GitSteps<T>): GitSteps<T | null> {
  const { result, isWhole } = yield* watchSteps(steps);
  return isWhole ? result : null;
}

/** The outcome of `steps`, and whether git answered every one of them. */
export function* watchSteps<T>(steps: GitSteps<T>): GitSteps<{ result: T; isWhole: boolean }> {
  let isWhole = true;
  let answer: string | null = null;
  while (true) {
    // A synchronous call is made in here, and nothing else runs meanwhile.
    const before = unanswered;
    const step = steps.next(answer);
    if (unanswered !== before) isWhole = false;
    if (step.done) return { result: step.value, isWhole };
    answer = yield step.value;
    if (step.value instanceof Promise && unansweredCalls.has(step.value)) isWhole = false;
  }
}

export interface GitCallOptions {
  /** Variables for this call: the guard of a read of file content (git/work-tree.ts). */
  environment?: Readonly<Record<string, string>>;
  /**
   * The attributes this call sees. "configured" reads the user's own file too, "hidden" none
   * but `info/attributes` (git 2.41). By default the user's own file is left out.
   */
  attributes?: "configured" | "hidden";
  /** What the command reads on its standard input, in the same characters as its answer. */
  input?: string;
  /** The answer untouched, one character for each byte: a list of names needs its first space and its odd bytes. */
  bytes?: boolean;
  /** Told how git ended: its exit status, or null when it did not end by itself. */
  onExit?: (status: number | null) => void;
  /** With it the answer is awaited, and git is ended once it is aborted. */
  stop?: AbortSignal | undefined;
  /** The most bytes of an answer to hold. A longer one is none. */
  maxBytes?: number | undefined;
  /** How long an awaited call may take. */
  limitMs?: number | undefined;
  /** For who reads what git says and not how much: throw `NoAnswer` where it was silent. */
  mustAnswer?: boolean | undefined;
}

/**
 * Run a git command in `cwd` and return trimmed stdout (untouched with `bytes`), or `null` if the call
 * failed for ANY reason (non-zero exit, timeout, signal, missing binary, throw).
 * Every git read made through it is fail-soft.
 *
 * With `stop` the answer is awaited, and it is the same one: the event loop goes on
 * meanwhile, and once `stop` is aborted git is ended and the answer is null. Only there can
 * git have more time, `limitMs`, because nobody is kept waiting.
 *
 * With `mustAnswer` null is only what git refused, or said at too great a length. When it was
 * ended before that, by `stop` too, or could not be started, `NoAnswer` is thrown.
 */
export function git(
  cwd: string,
  args: string[],
  options?: GitCallOptions & { stop?: undefined },
): string | null;
export function git(
  cwd: string,
  args: string[],
  options: GitCallOptions & { stop: AbortSignal },
): Promise<string | null>;
export function git(cwd: string, args: string[], options: GitCallOptions): GitAnswer;
export function git(cwd: string, args: string[], options: GitCallOptions = {}): GitAnswer {
  const { stop, limitMs = GIT_TIMEOUT_MS, maxBytes = GIT_MAX_BYTES, onExit, mustAnswer = false } = options;
  const encoding = options.bytes === true ? "latin1" : "utf8";
  const input = options.input === undefined ? undefined : Buffer.from(options.input, encoding);
  const answerOf = (stdout: string): string => (options.bytes === true ? stdout : stdout.trim());
  const command = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    ...(options.attributes === "configured" ? [] : ["-c", "core.attributesFile=/dev/null"]),
    ...(options.attributes === "hidden" ? [`--attr-source=${EMPTY_TREE_SHA1}`] : []),
    ...args,
  ];
  if (stop !== undefined) {
    const ended = new AbortController();
    let letGo = () => {};
    let isWhole = true;
    const answer = new Promise<string | null>((resolve, silent) => {
      stop.throwIfAborted();
      // Node would run it in the daemon's own folder, where `spawnSync` runs nothing.
      if (cwd === "") throw new Error("git needs a folder");
      let read = 0;
      let child: ReturnType<typeof execFile>;
      startPastHangUps((again) => {
        child = execFile(
          "git",
          command,
          {
            cwd,
            env: gitEnvironment(options.environment),
            signal: ended.signal,
            encoding,
            maxBuffer: maxBytes,
            windowsHide: true,
          },
          (error, stdout) => {
            if (error?.signal === "SIGHUP" && !ended.signal.aborted && again()) return;
            onExit?.(error === null ? 0 : typeof error.code === "number" ? error.code : null);
            if (error === null) resolve(answerOf(stdout));
            else if (gitOutcome(error, null) === "silent") silent(error);
            else {
              isWhole = gitOutcome(error, null) === "answered";
              resolve(null);
            }
          },
        );
        child.stdin?.on("error", () => {}); // Git may end before it has read all of it.
        child.stdin?.end(input);
        child.stdout?.on("data", (part: string) => {
          read += part.length;
        });
      });
      // Not left to the callback, which waits for whoever else holds git's output open.
      const end = () => {
        ended.abort();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref(); // One that a dead disk holds cannot be ended, and the daemon can.
        silent();
      };
      const cancelLimit = atLimit(limitMs, () => read, end);
      stop.addEventListener("abort", end);
      letGo = () => {
        cancelLimit();
        stop.removeEventListener("abort", end);
      };
    })
      .catch(() => {
        // Also where `execFile` throws, as for a folder that is none.
        isWhole = false;
        if (mustAnswer) throw new NoAnswer("git did not answer");
        return null;
      })
      .finally(() => {
        letGo();
        if (!isWhole) unansweredCalls.add(answer);
      });
    return answer;
  }
  let outcome: GitOutcome = "silent";
  try {
    const res = pastHangUps(() =>
      spawnSync("git", command, {
        cwd,
        env: gitEnvironment(options.environment),
        input,
        timeout: GIT_TIMEOUT_MS,
        encoding,
        maxBuffer: maxBytes,
        windowsHide: true,
      }),
    );
    outcome = gitOutcome(res.error, res.status);
    onExit?.(outcome === "answered" ? res.status : null);
    if (outcome === "answered") return res.status === 0 ? answerOf(res.stdout ?? "") : null;
  } catch {
    // It could not be started.
  }
  unanswered++;
  if (mustAnswer && outcome === "silent") throw new NoAnswer("git did not answer");
  return null;
}

/** What `git` gives back: its answer, or with `stop` a promise of it. */
export type GitAnswer = string | null | Promise<string | null>;

/**
 * Questions that follow from one another, each `yield git(...)`. So one text serves a hook,
 * which waits for git, and the daemon, whose event loop goes on meanwhile.
 */
export type GitSteps<T> = Generator<GitAnswer, T, string | null>;

/** The outcome of `steps` that were given no `stop`. */
export function finishSteps<T>(steps: GitSteps<T>): T {
  let step = steps.next(null);
  while (!step.done) step = steps.next(step.value as string | null);
  return step.value;
}

/** The outcome of `steps` whose calls have a `stop`. */
export async function awaitSteps<T>(steps: GitSteps<T>): Promise<T> {
  let step = steps.next(null);
  while (!step.done) step = steps.next(await step.value);
  return step.value;
}

/**
 * Run a git command for its EXIT STATUS (not stdout). Returns the numeric exit
 * code, or null when the call could not run at all (timeout/signal/missing
 * binary/throw). Lets callers distinguish "git answered 1" (a real negative)
 * from "git could not be consulted" (unknown) - the `git()` reader above collapses
 * both to null, which is wrong for ancestry checks. Same hard timeout.
 */
export function runGitStatus(cwd: string, args: string[]): number | null {
  try {
    const res = pastHangUps(() =>
      spawnSync(
        "git",
        [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.attributesFile=/dev/null",
          ...args,
        ],
        {
          cwd,
          env: gitEnvironment(),
          timeout: GIT_TIMEOUT_MS,
          encoding: "utf8",
          maxBuffer: GIT_MAX_BYTES,
          windowsHide: true,
        },
      ),
    );
    if (gitOutcome(res.error, res.status) === "answered") return res.status;
  } catch {
    // It could not be started.
  }
  unanswered++;
  return null;
}

/** Asks git with `onExit`, so that the arguments stand in a call of `git`, where the boundary
 *  gate reads them. */
type AskForExit<Answer> = (onExit: (status: number | null) => void) => Answer;

/** The same of an awaited git, null when it could not be consulted. */
export async function exitStatusOf(ask: AskForExit<Promise<unknown>>): Promise<number | null> {
  let status: number | null = null;
  await ask((exit) => {
    status = exit;
  });
  return status;
}

/** The same as a step, in both of its forms. */
export function* exitStatusSteps(ask: AskForExit<GitAnswer>): GitSteps<number | null> {
  let status: number | null = null;
  yield ask((exit) => {
    status = exit;
  });
  return status;
}

function isAbsentInfoAttributes(dirPath: string): boolean {
  try {
    lstatSync(join(dirPath, "info", "attributes"));
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

/**
 * The top of a work tree whose content can be read without a filter of the repository's
 * running, or null. `probe` is the git folder, the common one, the top and the object format:
 * 1. Its object format must be `sha1`, so that `--attr-source=<EMPTY_TREE_SHA1>` resolves to
 *    the built-in empty tree rather than a planted ref in SHA-256 repos.
 * 2. Neither `<gitDir>/info/attributes` nor `<commonDir>/info/attributes` may exist, because
 *    `info/attributes` overrides `--attr-source` and can invoke repository-configured
 *    clean/smudge/process/textconv filters.
 */
export function workTreeTop(probe: string | null): string | null {
  const lines = probe?.split(/\r?\n/) ?? [];
  const [gitDir, commonDir, toplevel, objectFormat] = lines;
  if (lines.length !== 4 || objectFormat !== "sha1") return null;
  if (![gitDir, commonDir, toplevel].every((path) => path !== undefined && isAbsolute(path))) return null;
  return isAbsentInfoAttributes(gitDir!) && isAbsentInfoAttributes(commonDir!) ? toplevel! : null;
}
