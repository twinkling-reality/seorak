/**
 * A repository with a session in it, driven by the installed hooks and `seorak verify`
 * themselves. A test file keeps where its session is in variables of its own, because many tests
 * move it, and these helpers read them at each call.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";

export const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
export const SESSION = "11111111-2222-4333-8444-555555555555";
export const OTHER = "11111111-2222-4333-8444-666666666666";
export const TEST = 'it("adds", () => { expect(1 + 1).toBe(2); });\n';
export const SKIPPED = TEST.replace("it(", "it.skip(");
export const bin = (name: string) => new URL(`../../bin/${name}`, import.meta.url).pathname;
export const NODE = ["--experimental-strip-types", "--no-warnings"];
export const SKIP_SEEN = { status: "hygiene_warning", verdict: "blocked", diffInspected: true, skipsAdded: 1 };
export const READY = { status: "clean", verdict: "ready", diffInspected: true, skipsAdded: 0 };

type Agent = "claude" | "gemini" | "cursor";
type Payload = Record<string, unknown>;
const NAMES = {
  claude: { start: "SessionStart", tool: "PostToolUse", end: "SessionEnd" },
  gemini: { start: "SessionStart", tool: "AfterTool", end: "SessionEnd" },
  cursor: { start: "sessionStart", tool: "postToolUse", end: "sessionEnd" },
} as const;
type Phase = keyof (typeof NAMES)["claude"];
export const BINS = { start: "hook-session-start.mjs", tool: "hook-tool-use.mjs", end: "hook-session-end.mjs" };

/** Where the session is, whose it is, and what its hooks find in their environment besides. */
export interface Place {
  session: string;
  root: string;
  repo: string;
  state: string;
  agent: Agent;
  extra: NodeJS.ProcessEnv;
}

/** A reflog holds whole seconds, and an agent asks its model before it can commit. */
export const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1_000));

export function hooksOf(place: () => Place) {
  function environment(): NodeJS.ProcessEnv {
    const { root, state, extra } = place();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    return {
      ...env,
      GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      HOME: join(root, "home"),
      PATH: [join(root, "bin"), process.env.PATH].join(delimiter),
      SEORAK_DIR: state, SEORAK_CONTROL_DIR: join(root, "control"), SEORAK_MOMENTUM: "1",
      ...extra,
    };
  }
  const git = (...args: string[]) => execFileSync(REAL_GIT, args, { cwd: place().repo, env: environment(), stdio: "pipe" });
  const write = (name: string, text: string) => writeFileSync(join(place().repo, name), text);
  function commit(): void {
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "work");
  }

  function hook(phase: Phase, payload: Payload = {}, nodeArguments: string[] = []) {
    const { agent, session, repo, root } = place();
    const id = agent === "cursor"
      ? { conversation_id: session, cursor_version: "1.7.2", workspace_roots: [repo] }
      : { session_id: session, cwd: repo, transcript_path: "/none", ...(agent === "gemini" && { agent: "gemini-cli" }) };
    const input = { ...id, hook_event_name: NAMES[agent][phase], ...(phase === "end" && { reason: "other" }), ...payload };
    return spawnSync(process.execPath, [...NODE, ...nodeArguments, bin(BINS[phase])], {
      cwd: root, env: environment(), encoding: "utf8", input: JSON.stringify(input),
    });
  }
  const start = (source = "startup") => hook("start", { source });
  const end = () => hook("end");

  function edit(name: string, text: string): void {
    const { agent, repo } = place();
    write(name, text);
    const file_path = join(repo, name);
    const tool_input = { file_path, content: text };
    if (agent === "claude") hook("tool", { tool_name: "Write", tool_input, tool_response: { type: "update" } });
    else if (agent === "gemini") hook("tool", { tool_name: "write_file", tool_input, tool_response: { llmContent: "ok" } });
    else hook("tool", { hook_event_name: "afterFileEdit", file_path, edits: [{ old_string: "a", new_string: "b" }] });
  }
  function shell(command: string): void {
    const tool_input = { command };
    if (place().agent === "cursor") hook("tool", { tool_name: "Shell", tool_input, tool_output: JSON.stringify({ exitCode: 0, stdout: "ok" }) });
    else hook("tool", { tool_name: "Bash", tool_input, tool_response: { stdout: "ok", interrupted: false } });
  }
  const passTests = () => shell("npm test");

  function verify(...named: string[]) {
    const { stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify", "--strict", "--json", ...named], {
      cwd: place().repo, env: environment(), encoding: "utf8",
    });
    const { status, handoff, receipt } = JSON.parse(stdout);
    return { status, verdict: handoff.verdict, diffInspected: receipt.hygiene.diffInspected, skipsAdded: receipt.hygiene.skipsAdded };
  }
  function stored(kind: string): any[] {
    const database = new DatabaseSync(join(place().state, "history.sqlite"), { readOnly: true } as object);
    try {
      return database.prepare("SELECT payload_json FROM local_event WHERE kind = ? ORDER BY local_seq").all(kind)
        .map((row) => JSON.parse(String((row as { payload_json: string }).payload_json)));
    } finally {
      database.close();
    }
  }
  const counts = () => stored("session.delta").map((delta) => delta.commitsLanded);
  /** The exit code of `seorak verify --strict` in a folder, and why it read no diff. */
  function strict(cwd: string, ...named: string[]) {
    const { status, stdout } = spawnSync(process.execPath, [...NODE, bin("seorak.mjs"), "verify", "--strict", "--json", ...named], {
      cwd, env: environment(), encoding: "utf8",
    });
    return { exit: status, diffUnread: JSON.parse(stdout).diffUnread };
  }

  /** Every git call whose arguments hold `match` takes longer than the collector waits, while `run` runs. */
  function withSlowGit(match: string, run: () => void): void {
    const { root } = place();
    writeFileSync(join(root, "slow"), match);
    run();
    rmSync(join(root, "slow"));
  }
  /** The end hook, killed right after its `nth` SQLite commit: 1 reads the start, 2 stores the
   *  end, 3 the delta, 4 the receipt, 5 forgets the start. */
  function endKilledAfter(nth: number): void {
    const preload = join(place().root, "kill.mjs");
    writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
const exec = DatabaseSync.prototype.exec;
let n = 0;
DatabaseSync.prototype.exec = function (sql) {
  const result = exec.call(this, sql);
  if (/^\\s*COMMIT/i.test(sql) && ++n === ${nth}) process.kill(process.pid, "SIGKILL");
  return result;
};
`);
    expect(hook("end", {}, ["--import", preload]).signal).toBe("SIGKILL");
  }

  /** Another repository beside this one, and the path of it. */
  function makeRepo(name: string): string {
    const { root } = place();
    const repo = join(root, name);
    mkdirSync(repo);
    begin(hooksOf(() => ({ ...place(), repo })), { [`${basename(name)}.md`]: name });
    return repo;
  }
  async function skipAndCommit(...options: string[]): Promise<void> {
    start();
    await nextSecond();
    edit("a.test.ts", SKIPPED);
    passTests();
    git("add", "-A");
    git("commit", "-q", "-m", "work", ...options);
  }
  async function resumeAndEdit(value: number): Promise<void> {
    start("resume");
    await nextSecond();
    edit("b.ts", `export const b = ${value};\n`);
    passTests();
  }
  return {
    environment, git, write, commit, hook, start, end, edit, shell, passTests, verify, stored, counts, strict,
    withSlowGit, endKilledAfter, makeRepo, skipAndCommit, resumeAndEdit,
  };
}

function begin({ git, write, commit }: ReturnType<typeof hooksOf>, files: Record<string, string> = {}): void {
  git("init", "-q", "-b", "main");
  for (const [name, text] of Object.entries({ ...files, "a.test.ts": TEST, "b.ts": "export const b = 0;\n" })) write(name, text);
  commit();
}

/** A folder of its own with the repository in it. Its git takes three seconds where `slow` names a
 *  part of the arguments, and writes down what it was asked once there is a file `asked`. */
export function makePlace(): Place {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-review-join-")));
  const place: Place = { session: SESSION, root, repo: join(root, "repo"), state: join(root, "state"), agent: "claude", extra: {} };
  for (const folder of ["repo", "bin", "home"]) mkdirSync(join(root, folder));
  writeFileSync(join(root, "bin", "git"), `#!/bin/bash
if [ -e "${root}/slow" ] && [[ "$*" == *"$(cat "${root}/slow")"* ]]; then sleep 3; fi
if [ -e "${root}/asked" ]; then echo "$*" >> "${root}/asked"; fi
exec "${REAL_GIT}" "$@"
`);
  chmodSync(join(root, "bin", "git"), 0o755);
  begin(hooksOf(() => place));
  return place;
}
