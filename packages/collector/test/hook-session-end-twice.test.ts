/**
 * hook-session-end-twice.test.ts: what a session keeps when its end hook runs more than
 * once, by the installed hooks themselves. Gemini CLI ends an interactive session two or
 * three times in a row, and an end can fail or be killed before it has stored all it measured.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SessionDeltaEvent, SessionEvent, SessionIntegrityEvent } from "@seorak/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GEMINI_EVENT_BINS } from "../src/install.ts";
import { commitsLandedIn } from "../src/landed-commits.ts";
import { buildLocalOverview } from "../src/local-projection.ts";
import { readSessionCursor, writeSessionCursor } from "../src/session-cursors.ts";

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const SESSION = "11111111-2222-4333-8444-555555555555";
const TEST_FILE = 'it("adds", () => { expect(1 + 1).toBe(2); });\n';

let root: string;
let repo: string;
let state: string;
let edits: number;

function environment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const name = { GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid" };
  const committer = { GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  return {
    ...env, ...name, ...committer,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    HOME: join(root, "home"),
    PATH: [join(root, "bin"), process.env.PATH].join(delimiter),
    SEORAK_DIR: state,
    SEORAK_CONTROL_DIR: join(root, "control"),
    SEORAK_MOMENTUM: "1",
  };
}

const chat = () => join(root, "chats", "session-1.json");
const git = (...args: string[]) => execFileSync(REAL_GIT, args, { cwd: repo, env: environment(), stdio: "pipe" });

function commit(times = 1): void {
  for (let i = 0; i < times; i++) {
    writeFileSync(join(repo, "sum.ts"), `export const n = ${++edits};\n`);
    git("commit", "-qam", `edit ${edits}`);
  }
}

const hookArguments = (bin: string) => [
  "--experimental-strip-types",
  "--no-warnings=ExperimentalWarning",
  new URL(`../bin/${bin}`, import.meta.url).pathname,
];

const END = { agent: "gemini-cli", hook_event_name: "SessionEnd", session_id: SESSION, reason: "exit" };

/** Run one hook as Gemini CLI does. Its exit code, or the signal that ended it. */
function hook(
  event: keyof typeof GEMINI_EVENT_BINS,
  source = "startup",
  nodeOptions: string[] = [],
): number | string | null {
  const { status, signal, stdout } = spawnSync(
    process.execPath,
    [...nodeOptions, ...hookArguments(GEMINI_EVENT_BINS[event]!)],
    {
      cwd: repo,
      env: environment(),
      encoding: "utf8",
      input: JSON.stringify({ ...END, cwd: repo, hook_event_name: event, source, prompt: "go on", transcript_path: chat() }),
    },
  );
  if (status === 0) expect(stdout).toBe("{}\n");
  return status ?? signal;
}

/** Run a script once, before the next git call whose arguments hold `match`. */
function beforeGit(match: string, script: string): void {
  writeFileSync(join(root, "script.match"), match);
  writeFileSync(join(root, "script.sh"), script);
}

function stored<K extends SessionEvent["kind"]>(kind: K): Extract<SessionEvent, { kind: K }>[] {
  const database = new DatabaseSync(join(state, "history.sqlite"), { readOnly: true } as object);
  try {
    return database
      .prepare("SELECT payload_json FROM local_event WHERE kind = ? ORDER BY local_seq")
      .all(kind)
      .map((row) => JSON.parse(String((row as { payload_json: string }).payload_json)));
  } finally {
    database.close();
  }
}

/** A row that another process stored. */
function store(kind: string, sessionId: string): void {
  const database = new DatabaseSync(join(state, "history.sqlite"));
  const now = new Date().toISOString();
  database
    .prepare("INSERT INTO local_event (event_id, session_id, kind, at, payload_json, captured_at) VALUES (?, ?, ?, ?, '{}', ?)")
    .run(`${kind}-row`, sessionId, kind, now, now);
  database.close();
}

const counts = () => stored("session.delta").map((delta: SessionDeltaEvent) => delta.commitsLanded);
const lastReceipt = () => stored("session.integrity").at(-1) as SessionIntegrityEvent | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-hook-end-twice-")));
  repo = join(root, "repo");
  state = join(root, "state");
  edits = 0;
  for (const folder of [repo, join(root, "bin"), join(root, "home"), join(root, "chats")]) mkdirSync(folder);
  writeFileSync(
    join(root, "bin", "git"),
    `#!/bin/bash
if [ -e "${root}/script.sh" ] && [[ "$*" == *"$(cat "${root}/script.match")"* ]] && mv "${root}/script.sh" "${root}/running.sh" 2>/dev/null; then HOOK=$PPID bash "${root}/running.sh"; fi
exec "${REAL_GIT}" "$@"
`,
  );
  chmodSync(join(root, "bin", "git"), 0o755);
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "sum.ts"), "export const n = 0;\n");
  writeFileSync(join(repo, "sum.test.ts"), TEST_FILE);
  git("add", ".");
  git("commit", "-qm", "first");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("a session that ends more than once", () => {
  it("keeps the commits and the receipt of its first end", () => {
    hook("SessionStart");
    git("rm", "-q", "sum.test.ts");
    commit(2);
    for (let i = 0; i < 3; i++) expect(hook("SessionEnd")).toBe(0);
    expect(counts()).toEqual([2]);
    expect(lastReceipt()?.receipt.hygiene).toMatchObject({ diffInspected: true, testCasesDeleted: 1 });
    expect(stored("session.end")).toHaveLength(1);
  });

  it.each(["machine.command", "session.linesurvival"])("knows a repeated end behind a %s of the daemon", (kind) => {
    hook("SessionStart");
    commit(2);
    hook("SessionEnd");
    store(kind, SESSION);
    hook("SessionEnd");
    expect(counts()).toEqual([2]);
  });

  it("stores one end of a session in a repository without a commit", () => {
    rmSync(join(repo, ".git"), { recursive: true });
    git("init", "-q");
    hook("SessionStart");
    for (let i = 0; i < 2; i++) hook("SessionEnd");
    expect(stored("session.end")).toHaveLength(1);
  });

  it("keeps the tokens that Gemini CLI wrote down between two ends", () => {
    const say = (...inputs: number[]) =>
      writeFileSync(
        chat(),
        JSON.stringify({
          messages: inputs.map((input) => ({ type: "gemini", model: "gemini-2.5-pro", tokens: { input, output: 1 } })),
        }),
      );
    hook("SessionStart");
    say(100);
    hook("SessionEnd");
    say(100, 800);
    hook("SessionEnd");
    hook("SessionEnd");
    const totals = stored("session.tokens");
    expect(totals.map((event) => event.models[0]?.inputTokens)).toEqual([100, 900, 900]);
    expect(new Set(totals.map(({ eventId }) => eventId)).size).toBe(3);
    // The last total is the one that counts, and the one that is there twice is no gap.
    const { usage, usageCountedSince } = buildLocalOverview({ directory: state, rangeDays: 7 });
    expect(usage.projects[0]!.tokensTotal).toBe(902);
    expect(usageCountedSince).toBeUndefined();
    expect(stored("session.end")).toHaveLength(1);
    expect(stored("session.integrity")).toHaveLength(1);
  });

  it("keeps how far the transcripts of the session and its subagents were read", () => {
    vi.stubEnv("SEORAK_DIR", state);
    hook("SessionStart");
    for (const id of [SESSION, `${SESSION}/agent-1`]) writeSessionCursor("transcript", id, `uuid of ${id}`);
    commit();
    for (let i = 0; i < 2; i++) hook("SessionEnd");
    expect(counts()).toEqual([1]);
    expect(readSessionCursor("git", SESSION)).toBeNull();
    for (const id of [SESSION, `${SESSION}/agent-1`]) {
      expect(readSessionCursor("transcript", id)).toBe(`uuid of ${id}`);
    }
  });

  it("stores another end after more work, though no start was seen", () => {
    hook("SessionStart");
    commit(2);
    hook("SessionEnd");
    hook("BeforeAgent");
    store("session.integrity", "another-session");
    hook("SessionEnd");
    expect(stored("session.end")).toHaveLength(2);
    expect(counts()).toEqual([2, undefined]);
    expect(commitsLandedIn(stored("session.delta"))).toBe(2);
  });

  it("adds what was committed after it was started again", () => {
    hook("SessionStart");
    commit(2);
    hook("SessionEnd");
    commit();
    hook("SessionStart", "resume");
    commit();
    for (let i = 0; i < 2; i++) hook("SessionEnd");
    expect(counts()).toEqual([2, 1]);
    expect(commitsLandedIn(stored("session.delta"))).toBe(3);
    expect(stored("session.end")).toHaveLength(2);
  });

  it("goes on from the first start after a repeated end whose receipt found a skipped test", () => {
    hook("SessionStart");
    writeFileSync(join(repo, "sum.test.ts"), TEST_FILE.replace("it(", "it.skip("));
    commit();
    for (let i = 0; i < 3; i++) hook("SessionEnd");
    expect(stored("session.integrity").map((event) => event.receipt.hygiene.skipsAdded)).toEqual([1]);
    hook("SessionStart", "resume");
    commit(2);
    hook("BeforeAgent");
    store("tool.call", SESSION);
    hook("SessionEnd");
    expect(lastReceipt()?.receipt.hygiene.skipsAdded).toBe(1);
    expect(counts()).toEqual([1, 2]);
  });

  it("counts from its start when the first end could not store its delta", () => {
    hook("SessionStart");
    commit(2);
    const history = join(state, "history.sqlite");
    beforeGit("--numstat", `mv "${history}" "${root}/kept" && mkdir "${history}"\n`);
    expect(hook("SessionEnd")).toBe(1);
    expect(existsSync(join(root, "kept"))).toBe(true);
    rmSync(history, { recursive: true });
    renameSync(join(root, "kept"), history);
    commit();
    expect(hook("SessionEnd")).toBe(0);
    expect(counts()).toEqual([3]);
  });

  it("goes on from a first end that waited in vain for the event log and stored its delta all the same", () => {
    hook("SessionStart");
    commit(2);
    const lock = join(state, "events.lock");
    const owner = JSON.stringify({ version: 1, pid: process.pid, token: "held", at: 0 });
    beforeGit("--numstat", `mkdir -p "${lock}" && printf '%s' '${owner}' > "${lock}/owner-held.json"\n`);
    expect(hook("SessionEnd")).toBe(0);
    expect(counts()).toEqual([2]);
    rmSync(lock, { recursive: true });
    hook("SessionStart", "resume");
    commit();
    hook("SessionEnd");
    expect(counts()).toEqual([2, 1]);
  });

  it("makes its receipt from its start when the first end was killed after the delta", () => {
    hook("SessionStart");
    git("rm", "-q", "sum.test.ts");
    commit();
    beforeGit("cat-file", "kill -9 $HOOK\n");
    expect(hook("SessionEnd")).toBe("SIGKILL");
    expect(counts()).toEqual([1]);
    expect(lastReceipt()).toBeUndefined();
    hook("SessionEnd");
    expect(counts()).toEqual([1]);
    expect(lastReceipt()?.receipt.hygiene.testCasesDeleted).toBe(1);
  });

  // Gemini CLI does not wait for this hook when its terminal is closed, and its own exit
  // then sends SIGHUP to all that ran in there.
  it("stores all of an end whose terminal is closed while the hook loads", () => {
    hook("SessionStart");
    git("rm", "-q", "sum.test.ts");
    commit(2);
    const preload = new URL("./support/hang-up-while-loading.mjs", import.meta.url).href;
    expect(hook("SessionEnd", "startup", ["--import", preload])).toBe(0);
    expect(stored("session.end")).toHaveLength(1);
    expect(counts()).toEqual([2]);
    expect(lastReceipt()?.receipt.hygiene.testCasesDeleted).toBe(1);
  });

  it("measures the same when each git it starts is hung up on with the terminal", () => {
    hook("SessionStart");
    git("rm", "-q", "sum.test.ts");
    commit(2);
    writeFileSync(join(repo, "sum.ts"), "export const n = 9;\nexport const m = 9;\n");
    writeFileSync(join(repo, "new.ts"), "export {};\n");
    const measured = () => {
      expect(hook("SessionEnd")).toBe(0);
      const { eventId: _, at: __, ...delta } = stored("session.delta").at(-1)!;
      return { delta, receipt: lastReceipt()?.receipt };
    };
    cpSync(state, join(root, "before"), { recursive: true });
    const undisturbed = measured();
    expect(undisturbed.delta).toMatchObject({ commitsLanded: 2, filesTouchedUncommitted: 2 });
    expect(undisturbed.receipt?.hygiene.testCasesDeleted).toBe(1);

    rmSync(state, { recursive: true });
    renameSync(join(root, "before"), state);
    // The hook and the first try of each git call get the signal, as one foreground group does.
    writeFileSync(
      join(root, "bin", "git"),
      `#!/bin/bash\ncalled="${root}/$(printf '%s' "$*" | cksum | tr ' ' -)"\nif [ ! -e "$called" ]; then touch "$called"; kill -HUP $PPID $$; fi\nexec "${REAL_GIT}" "$@"\n`,
    );
    expect(measured()).toEqual(undisturbed);
  });

  it("stores no delta that git did not answer for, and the next end stores it", () => {
    hook("SessionStart");
    commit(2);
    writeFileSync(join(repo, "sum.ts"), "export const n = 9;\nexport const m = 9;\n");
    beforeGit("diff --numstat", "exec sleep 3");
    expect(hook("SessionEnd")).toBe(0);
    expect(stored("session.end")).toHaveLength(1);
    expect(stored("session.integrity")).toHaveLength(1);
    expect(stored("session.delta")).toEqual([]);

    expect(hook("SessionEnd")).toBe(0);
    expect(stored("session.delta")).toMatchObject([{ commitsLanded: 2, filesTouchedUncommitted: 1, linesAddedUncommitted: 2 }]);
  });

  it("counts its commits once when a second end runs inside the first", () => {
    hook("SessionStart");
    git("rm", "-q", "sum.test.ts");
    commit(2);
    writeFileSync(join(root, "end.json"), JSON.stringify({ ...END, cwd: repo }));
    const command = [process.execPath, ...hookArguments("hook-session-end.mjs")].map((word) => `"${word}"`);
    beforeGit("rev-list --count", `${command.join(" ")} < "${root}/end.json" > "${root}/second.txt"\n`);
    expect(hook("SessionEnd")).toBe(0);
    expect(readFileSync(join(root, "second.txt"), "utf8")).toBe("{}\n");
    expect(counts()).toEqual([2]);
    const deleted = stored("session.integrity").map((event) => event.receipt.hygiene.testCasesDeleted);
    expect(deleted).toEqual([1, 1]);
  });

  it("counts from its start when git was too slow at the first end", () => {
    hook("SessionStart");
    commit(2);
    beforeGit("rev-list --count", "sleep 3\n");
    hook("SessionEnd");
    expect(counts()).toEqual([undefined]);
    commit();
    hook("SessionEnd");
    expect(counts()).toEqual([undefined, 3]);
    expect(readFileSync(join(state, "events.jsonl"), "utf8").match(/"commitsLanded":3/g)).toHaveLength(1);
  });
});
