/**
 * One conversation, written down the way each passively tailed agent writes it, so a rule
 * that the three tailers share is told once and checked on all of them.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { pollAntigravityOnce } from "../../src/antigravity-tailer.ts";
import { sweepCodexRollouts } from "../../src/codex-tailer.ts";
import { pollOpenCodeOnce } from "../../src/opencode-tailer.ts";
import { localHistoryDatabasePath } from "../../src/paths.ts";

export interface PassiveConversation {
  /** The file that the agent writes: a transcript, or OpenCode's database. */
  path: string;
  /** The developer's prompt. The first one begins the conversation. A number is written as it is. */
  prompt(at: string | number): void;
  /** Two edits of `a.txt` in the repository, then a test run that passes. Or only one of them. */
  work(at: string, only?: "edits" | "check"): void;
  /** A new file in the repository, written by the agent's own tool. */
  create(at: string, name: string, text: string): void;
  /** A test run or an edit that has no result yet, and its result: it passed. */
  begin(at: string, what: "check" | "edit"): void;
  finish(at: string): void;
  /** 100 more input tokens. Codex names the model in a row of its own, which `false` leaves out. */
  tokens(at: string, model: string | false): void;
  /** One poll of the tailer, as of `now`. */
  poll(now: string, signal?: AbortSignal, onHeldUp?: () => void): Promise<number>;
  /** What the tailer saved about this conversation. */
  saved(): Record<string, unknown>;
  /** Change what the tailer saved. */
  resave(change: (entry: Record<string, unknown>) => void): void;
}

const ID = "019f4ccd-0cea-7492-a137-e55d0be08fee";
const jsonLines = (rows: object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function savedEntry(statePath: string, group: "files" | "sessions"): Record<string, unknown> {
  const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, object>;
  return Object.values(state[group]!)[0] as Record<string, unknown>;
}

function resaveEntry(
  statePath: string,
  group: "files" | "sessions",
  change: (entry: Record<string, unknown>) => void,
): void {
  const state = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, object>;
  change(Object.values(state[group]!)[0] as Record<string, unknown>);
  writeFileSync(statePath, JSON.stringify(state));
}

/** Codex finds its folders in the environment, so this one also points it there. */
function codex(sandbox: string, stateDir: string, repo: string): PassiveConversation {
  const sessions = join(sandbox, "codex-sessions");
  const day = join(sessions, "2026", "12", "01");
  const rollout = join(day, `rollout-2026-12-01T09-00-00-${ID}.jsonl`);
  mkdirSync(day, { recursive: true });
  process.env.SEORAK_CODEX_DIR = sessions;
  let calls = 0;
  let input = 0;
  let open: { call_id: string; what: "check" | "edit" };
  const write = (at: string | number, rows: { type: string; payload: object }[]): void => {
    appendFileSync(rollout, jsonLines(rows.map((row) => ({ timestamp: at, ...row }))));
  };
  const edit = (call_id = `call-${(calls += 1)}`) => ({
    type: "event_msg",
    payload: {
      type: "patch_apply_end",
      call_id,
      success: true,
      status: "completed",
      changes: { [join(repo, "a.txt")]: { type: "update", unified_diff: "+b\n-a" } },
    },
  });
  const testRun = (call_id: string) => ({
    type: "response_item",
    payload: { type: "function_call", name: "exec_command", call_id, arguments: '{"cmd":"npm test"}' },
  });
  const passed = (call_id: string) => ({
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id,
      output: "Chunk ID: 1\nWall time: 0.2 seconds\nProcess exited with code 0\nOutput:\nok",
    },
  });
  return {
    path: rollout,
    prompt: (at) => {
      if (!existsSync(rollout)) {
        write(at, [{ type: "session_meta", payload: { id: ID, cwd: repo, cli_version: "0.151.0" } }]);
      }
      write(at, [{ type: "event_msg", payload: { type: "user_message", message: "go" } }]);
    },
    work: (at, only) => {
      const call_id = `call-${(calls += 1)}`;
      write(at, [
        ...(only === "check" ? [] : [edit(), edit()]),
        ...(only === "edits" ? [] : [testRun(call_id), passed(call_id)]),
      ]);
    },
    create: (at, name, content) => {
      writeFileSync(join(repo, name), content);
      const { type, payload } = edit();
      write(at, [{ type, payload: { ...payload, changes: { [join(repo, name)]: { type: "add", content } } } }]);
    },
    begin: (at, what) => {
      open = { call_id: `call-${(calls += 1)}`, what };
      const patch = { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch" };
      write(at, [
        what === "check"
          ? testRun(open.call_id)
          : { type: "response_item", payload: { ...patch, call_id: open.call_id } },
      ]);
    },
    finish: (at) => {
      const { call_id, what } = open;
      const output = { type: "custom_tool_call_output", call_id, output: "Exit code: 0\nSuccess." };
      write(
        at,
        what === "check"
          ? [passed(call_id)]
          : [edit(call_id), { type: "response_item", payload: output }],
      );
    },
    tokens: (at, model) => {
      input += 100;
      write(at, [
        ...(model === false ? [] : [{ type: "turn_context", payload: { model } }]),
        {
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: {
                input_tokens: input,
                cached_input_tokens: 0,
                output_tokens: 0,
                total_tokens: input,
              },
            },
          },
        },
      ]);
    },
    poll: (now, signal, onHeldUp) => sweepCodexRollouts(now, signal, undefined, onHeldUp),
    saved: () => savedEntry(join(stateDir, "codex-tail.json"), "files"),
    resave: (change) => resaveEntry(join(stateDir, "codex-tail.json"), "files", change),
  };
}

function antigravity(sandbox: string, stateDir: string, repo: string): PassiveConversation {
  const root = join(sandbox, "antigravity");
  const logs = join(root, "brain", ID, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });
  const summaries = new DatabaseSync(join(root, "conversation_summaries.db"));
  summaries.exec(
    "CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, status TEXT)",
  );
  summaries
    .prepare("INSERT OR IGNORE INTO conversation_summaries VALUES (?, ?, NULL, 0, 'IDLE')")
    .run(ID, JSON.stringify([pathToFileURL(repo).href]));
  summaries.close();
  const write = (at: string | number, rows: object[]): void => {
    appendFileSync(path, jsonLines(rows.map((row) => ({ created_at: at, ...row }))));
  };
  const edit = {
    name: "replace_file_content",
    args: { TargetFile: join(repo, "a.txt"), TargetContent: "a", ReplacementContent: "b" },
  };
  const test = { name: "run_command", args: { CommandLine: "npm test" } };
  const done = { type: "GENERIC", status: "DONE", content: "Command exited with code 0." };
  return {
    path,
    prompt: (at) => write(at, [{ type: "USER_INPUT" }]),
    work: (at, only) => {
      const calls = [
        ...(only === "check" ? [] : [edit, edit]),
        ...(only === "edits" ? [] : [test]),
      ];
      write(at, [{ type: "PLANNER_RESPONSE", tool_calls: calls }, ...calls.map(() => done)]);
    },
    create: (at, name, CodeContent) => {
      writeFileSync(join(repo, name), CodeContent);
      const args = { TargetFile: join(repo, name), CodeContent };
      write(at, [{ type: "PLANNER_RESPONSE", tool_calls: [{ name: "write_file", args }] }, done]);
    },
    begin: (at, what) =>
      write(at, [{ type: "PLANNER_RESPONSE", tool_calls: [what === "check" ? test : edit] }]),
    finish: (at) => write(at, [done]),
    tokens: (at, model) => write(at, [{ type: "PLANNER_RESPONSE", model, input_tokens: 100 }]),
    poll: (nowIso, signal, onHeldUp) =>
      pollAntigravityOnce({ antigravityDirs: [root], collectorDirectory: stateDir, nowIso, ...(signal && { signal }), ...(onHeldUp && { onHeldUp }) }),
    saved: () => savedEntry(join(stateDir, "antigravity-tail.json"), "files"),
    resave: (change) => resaveEntry(join(stateDir, "antigravity-tail.json"), "files", change),
  };
}

function opencode(sandbox: string, stateDir: string, repo: string): PassiveConversation {
  const dbPath = join(sandbox, "opencode.db");
  const withDatabase = (use: (database: DatabaseSync) => void): void => {
    const database = new DatabaseSync(dbPath);
    use(database);
    database.close();
  };
  withDatabase((database) =>
    database.exec(`
      CREATE TABLE IF NOT EXISTS session_v2 (
        id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT, fork_session_id TEXT,
        time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT
      );
      CREATE TABLE IF NOT EXISTS session_message (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, type TEXT NOT NULL, data TEXT,
        time_created INTEGER, PRIMARY KEY (session_id, seq)
      );
    `),
  );
  let seq = 0;
  let open: { call: ReturnType<typeof tool>; created: number };
  const write = (at: string | number, type: string, data: object): void =>
    withDatabase((database) => {
      const ms = typeof at === "number" ? at : Date.parse(at);
      database
        .prepare("INSERT OR IGNORE INTO session_v2 VALUES (?, ?, '2.0.18', NULL, NULL, ?, ?, ?, NULL)")
        .run(ID, repo, ms, ms, ms);
      database
        .prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)")
        .run(ID, (seq += 1), type, JSON.stringify(data), ms);
      database.prepare("UPDATE session_v2 SET time_updated = ?, time_idle = ?").run(ms, ms);
    });
  const tool = (name: string, input: object) => ({
    type: "tool",
    tool: name,
    state: { status: "completed", input, metadata: { exit: 0 } },
  });
  const test = tool("bash", { command: "npm test" });
  const edit = tool("edit", { filePath: join(repo, "a.txt"), oldString: "a", newString: "b" });
  return {
    path: dbPath,
    prompt: (at) => write(at, "user", { text: "go" }),
    work: (at, only) =>
      write(at, "assistant", {
        content: [...(only === "check" ? [] : [edit, edit]), ...(only === "edits" ? [] : [test])],
      }),
    create: (at, name, content) => {
      writeFileSync(join(repo, name), content);
      write(at, "assistant", { content: [tool("write", { filePath: join(repo, name), content })] });
    },
    begin: (at, what) => {
      open = { call: what === "check" ? test : edit, created: Date.parse(at) };
      const { input } = open.call.state;
      write(at, "assistant", {
        time: { created: open.created },
        content: [{ ...open.call, state: { status: "running", input } }],
      });
      // The program writes the idle time when its turn is over, and this one is not.
      withDatabase((database) => database.exec("UPDATE session_v2 SET time_idle = time_idle - 600000"));
    },
    finish: (at) =>
      withDatabase((database) => {
        const ms = Date.parse(at);
        const data = { time: { created: open.created, completed: ms }, content: [open.call] };
        database
          .prepare("UPDATE session_message SET data = ? WHERE seq = ?")
          .run(JSON.stringify(data), seq);
        database.prepare("UPDATE session_v2 SET time_updated = ?, time_idle = ?").run(ms, ms);
      }),
    tokens: (at, model) => write(at, "assistant", { model: { id: model }, tokens: { input: 100 } }),
    poll: (nowIso, signal, onHeldUp) =>
      pollOpenCodeOnce({ dbPath, collectorDirectory: stateDir, nowIso, ...(signal && { signal }), ...(onHeldUp && { onHeldUp }) }),
    saved: () => savedEntry(join(stateDir, "opencode-tail.json"), "sessions"),
    resave: (change) => resaveEntry(join(stateDir, "opencode-tail.json"), "sessions", change),
  };
}

/** Begin a conversation in `repo`, with the transcript in `sandbox` and Seorak's files in `stateDir`. */
export const PASSIVE_CONVERSATIONS: Record<
  "codex" | "antigravity" | "opencode",
  (sandbox: string, stateDir: string, repo: string) => PassiveConversation
> = { codex, antigravity, opencode };

/** Run `during` while no event can be stored: the history database cannot be opened. */
export async function withFailingAppends(
  stateDir: string,
  during: () => Promise<unknown>,
): Promise<void> {
  const history = localHistoryDatabasePath(stateDir);
  const away = `${history}.away`;
  if (existsSync(history)) renameSync(history, away);
  mkdirSync(history);
  try {
    await during();
  } finally {
    rmdirSync(history);
    if (existsSync(away)) renameSync(away, history);
  }
}
