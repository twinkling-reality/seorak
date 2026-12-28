/**
 * transcript-state-lost.test.ts: codex-tail.json or antigravity-tail.json is damaged or gone.
 * The daemon then begins anew, and must neither store a row twice nor give up a session that
 * it captured before. Only a transcript that was cut once is given up: the ids of its later
 * rows count the cuts, which only the lost state knew.
 */
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { appendEvents } from "../src/append.ts";
import { rowsWrittenOver } from "../src/captured-sessions.ts";
import { codexEventId, codexRolloutEventId } from "../src/codex-event-id.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { openLocalHistory } from "../src/local-store.ts";

/** The files that a power cut empties: no flush has taken their content to the disk. */
const unflushed = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    writeFileSync: (path: string, text: string, options?: { flush?: boolean }) => {
      actual.writeFileSync(path, text, options as object);
      if (options?.flush !== true) unflushed.add(path);
    },
    renameSync: (from: string, to: string) => {
      actual.renameSync(from, to);
      if (unflushed.delete(from)) unflushed.add(to);
    },
  };
});

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const CAPTURED = "019f4ccd-0cea-7492-a137-e55d0be08fee";
const NEVER = "019f4ccd-0cea-7492-a137-e55d0be08fff";
const iso = (at: number) => new Date(at).toISOString();
const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

interface Tool {
  name: string;
  state: string;
  file: (id: string) => string;
  /** Where the same transcript stands in another folder that is read too. */
  elsewhere: (path: string) => string;
  begin: (id: string, at: number) => unknown[];
  /** One call with its result. */
  call: (n: number, at: number) => unknown[];
  poll: (at: number) => Promise<number>;
}

let root: string;

const TOOLS: Tool[] = [
  {
    name: "codex",
    state: "codex-tail.json",
    file: (id) => join(root, "sessions", "2026", "12", "01", `rollout-2026-12-01T12-00-00-${id}.jsonl`),
    elsewhere: (path) => path.replace("/12/01/", "/12/02/"),
    begin: (id, at) => [{ timestamp: iso(at), type: "session_meta", payload: { id, cwd: root, cli_version: "0.142.5" } }],
    call: (n, at) => [
      {
        timestamp: iso(at),
        type: "event_msg",
        payload: { type: "patch_apply_end", call_id: `c${n}`, success: true, changes: { a: { type: "add", content: "x" }, b: { type: "add", content: "x" } } },
      },
    ],
    poll: (at) => sweepCodexRollouts(iso(at)),
  },
  {
    name: "antigravity",
    state: "antigravity-tail.json",
    file: (id) => join(root, "agy", "brain", id, ".system_generated", "logs", "transcript.jsonl"),
    elsewhere: (path) => path.replace("/agy/", "/agy2/"),
    begin: (_, at) => [{ type: "USER_INPUT", step_index: 0, created_at: iso(at), content: "hi" }],
    call: (n, at) => [
      { type: "PLANNER_RESPONSE", step_index: n * 3, created_at: iso(at), input_tokens: 5, output_tokens: 5, tool_calls: [{ name: "view_file", args: {} }, { name: "view_file", args: {} }] },
      { type: "GENERIC", step_index: n * 3 + 1, created_at: iso(at), status: "DONE" },
      { type: "GENERIC", step_index: n * 3 + 2, created_at: iso(at), status: "DONE" },
    ],
    poll: (at) => pollAntigravityOnce({ antigravityDirs: [join(root, "agy"), join(root, "agy2")], collectorDirectory: root, activatedAt: iso(at), nowIso: iso(at) }),
  },
];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "seorak-transcript-lost-"));
  mkdirSync(join(root, "sessions"));
  vi.stubEnv("SEORAK_DIR", root);
  vi.stubEnv("SEORAK_CODEX_DIR", join(root, "sessions"));
  vi.stubEnv("SEORAK_MOMENTUM", "0");
  vi.stubEnv("SEORAK_MACHINE", "0"); // A start holds how busy the machine is at that moment.
  unflushed.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Rows an agent adds to a transcript, which is then as old as they are. */
function write(path: string, rows: unknown[], at: number): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, jsonl(rows));
  utimesSync(path, at / 1000, at / 1000);
}

function stored(kind: string, session = CAPTURED): number {
  const history = openLocalHistory(root);
  try {
    return (
      history
        .prepare("SELECT COUNT(*) AS n FROM local_event WHERE kind = ? AND session_id = ?")
        .get(kind, session) as { n: number }
    ).n;
  } finally {
    history.close();
  }
}

describe.each(TOOLS)("the state of $name", (tool) => {
  const statePath = () => join(root, tool.state);
  const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.flat().join("\n");

  /** A session with two calls that the daemon captured and saw end. */
  async function capture(): Promise<string> {
    const path = tool.file(CAPTURED);
    write(tool.file(NEVER), [...tool.begin(NEVER, T0 - 120 * MINUTE), ...tool.call(1, T0 - 120 * MINUTE)], T0 - 120 * MINUTE);
    await tool.poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0), ...tool.call(2, T0)], T0);
    await tool.poll(T0 + MINUTE);
    await tool.poll(T0 + 60 * MINUTE);
    expect(stored("tool.call")).toBe(4);
    return path;
  }

  it.each([
    ["is damaged", () => writeFileSync(statePath(), '{"version":1,"fil')],
    ["is gone", () => rmSync(statePath())],
  ])("reads on in a captured session when it %s", async (_, lose) => {
    const path = await capture();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    lose();
    // Nothing new was written, so nothing is read again.
    expect(await tool.poll(T0 + 300 * MINUTE)).toBe(0);
    expect(await tool.poll(T0 + 300.5 * MINUTE)).toBe(0);
    expect(lines(warned)).toContain(
      "state reset, 1 idle file(s) classified historical, 1 captured before and read on when resumed",
    );
    write(path, tool.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
    await tool.poll(T0 + 302 * MINUTE);

    expect(stored("tool.call")).toBe(6);
    expect(stored("session.start")).toBe(1);
    expect(stored("session.integrity")).toBe(1);
    expect(stored("tool.call", NEVER)).toBe(0);
  });

  it.each([
    ["offset", 1.5],
    ["offset", 0],
    ["sessionId", null],
    ["sessionId", 5],
    ["startOffset", null],
    ["startOffset", "0"],
    ["startEmitted", "true"],
    ["skip", 1],
    ["tokensByModel", []],
    ["tokensByModel", { some: { inputTokens: "5", outputTokens: 5, cacheReadTokens: 0 } }],
    ["mark", { end: 9 }],
    ["cuts", 0],
    ["lastActivityAt", "yesterday"],
    ["goneSince", 7],
  ])("takes the entry of a session for lost whose %s is %j", async (field, value) => {
    const path = await capture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const state = JSON.parse(readFileSync(statePath(), "utf8"));
    expect(state.files[path]).toBeDefined();
    state.files[path][field] = value;
    writeFileSync(statePath(), JSON.stringify(state));
    write(path, tool.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
    await tool.poll(T0 + 302 * MINUTE);
    write(path, tool.call(4, T0 + 303 * MINUTE), T0 + 303 * MINUTE);
    await tool.poll(T0 + 304 * MINUTE);

    expect(stored("tool.call")).toBe(8);
    expect(stored("session.start")).toBe(1);
    const saved = JSON.parse(readFileSync(statePath(), "utf8")).files[path];
    expect(saved).toMatchObject({ sessionId: CAPTURED, startEmitted: true, skip: false });
    expect(saved[field]).not.toEqual(value);
  });

  it("gives a session up that was cut before the loss, and says so", async () => {
    const path = await capture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    // The agent takes the first call out of the transcript and writes on.
    rmSync(path);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0), ...tool.call(3, T0 + 61 * MINUTE), ...tool.call(4, T0 + 61 * MINUTE)], T0 + 61 * MINUTE);
    await tool.poll(T0 + 62 * MINUTE);
    expect(stored("tool.call")).toBe(8);
    rmSync(statePath());
    await tool.poll(T0 + 300 * MINUTE);
    failed.mockClear();
    write(path, tool.call(5, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
    await tool.poll(T0 + 302 * MINUTE);
    await tool.poll(T0 + 303 * MINUTE);

    expect(stored("tool.call")).toBe(8);
    expect(failed.mock.calls).toHaveLength(1);
    expect(lines(failed)).toContain("was cut since it was captured");
  });

  it("keeps a session that ran when the history could not be read", async () => {
    await capture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const running = CAPTURED.replace("fee", "aaa");
    const began = T0 + 300 * MINUTE;
    write(tool.file(running), [...tool.begin(running, began), ...tool.call(1, began)], began);
    rmSync(statePath());
    const history = join(root, "history.sqlite");
    renameSync(history, `${history}.away`);
    writeFileSync(history, "no database ".repeat(500));
    for (let minute = 1; minute <= 40; minute += 13) await tool.poll(began + minute * MINUTE);
    renameSync(`${history}.away`, history);
    await tool.poll(began + 41 * MINUTE);
    expect(stored("tool.call", running)).toBe(2);
    expect(stored("tool.call")).toBe(4);
  });

  it("is on the disk after a power cut", async () => {
    await capture();
    for (const file of unflushed) if (existsSync(file)) truncateSync(file);
    expect(Object.keys(JSON.parse(readFileSync(statePath(), "utf8")).files)).toContain(tool.file(CAPTURED));
  });
});

it("reads a second rollout of a captured codex session after the loss", async () => {
  const codex = TOOLS[0]!;
  const first = codex.file(CAPTURED);
  const second = first.replace("12-00-00", "13-00-00");
  for (const [n, path] of [first, second].entries()) {
    write(path, [...codex.begin(CAPTURED, T0), ...codex.call(n, T0)], T0);
  }
  await codex.poll(T0 + MINUTE);
  expect(stored("tool.call")).toBe(4);
  rmSync(join(root, codex.state));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await codex.poll(T0 + 300 * MINUTE);
  write(second, codex.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
  await codex.poll(T0 + 302 * MINUTE);
  expect(stored("tool.call")).toBe(6);
});

describe("a codex rollout after the loss", () => {
  const codex = TOOLS[0]!;
  const lose = () => rmSync(join(root, codex.state));
  const sibling = (path: string) => path.replace("12-00-00", "13-00-00");
  const patchCall = (at: number) => ({
    timestamp: iso(at), type: "response_item",
    payload: { type: "custom_tool_call", name: "apply_patch", call_id: "late", input: "" },
  });
  const patchEnd = (at: number) => ({
    timestamp: iso(at), type: "event_msg",
    payload: { type: "patch_apply_end", call_id: "late", success: true, changes: { a: { type: "add", content: "x" } } },
  });

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("asks the history nothing about old rollouts that have an entry", async () => {
    write(codex.file(NEVER), codex.begin(NEVER, T0 - 120 * MINUTE), T0 - 120 * MINUTE);
    await codex.poll(T0);
    // Every question to it fails from here on, and is logged.
    writeFileSync(join(root, "history.sqlite"), "no database ".repeat(500));
    vi.mocked(console.error).mockClear();
    await codex.poll(T0 + MINUTE);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("keeps one call for a patch that ended after it was given up", async () => {
    const path = codex.file(CAPTURED);
    const late = T0 + 26 * 60 * MINUTE;
    write(path, [...codex.begin(CAPTURED, T0), patchCall(T0)], T0);
    await codex.poll(T0 + MINUTE);
    await codex.poll(T0 + 25 * 60 * MINUTE);
    expect(stored("tool.call")).toBe(1);
    lose();
    await codex.poll(late - 30 * MINUTE);
    // A call that began since still waits for its own end.
    const next = { ...patchCall(late), payload: { ...patchCall(late).payload, call_id: "next" } };
    const files = { a: { type: "add", content: "x" }, b: { type: "add", content: "x" } };
    const nextEnd = { ...patchEnd(late), payload: { ...patchEnd(late).payload, call_id: "next", changes: files } };
    write(path, [next, patchEnd(late), nextEnd], late);
    await codex.poll(late + MINUTE);
    expect(stored("tool.call")).toBe(3);
  });

  it("is read on when another rollout of its session is gone", async () => {
    const first = codex.file(CAPTURED);
    const second = sibling(first);
    write(first, [...codex.begin(CAPTURED, T0), ...codex.call(1, T0)], T0);
    write(second, [...codex.begin(CAPTURED, T0 + 1), ...codex.call(2, T0 + 1)], T0);
    await codex.poll(T0 + MINUTE);
    rmSync(first);
    lose();
    await codex.poll(T0 + 300 * MINUTE);
    write(second, codex.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
    await codex.poll(T0 + 302 * MINUTE);
    expect(stored("tool.call")).toBe(6);
  });

  it("stays given up in another place when it was cut", async () => {
    const path = codex.file(CAPTURED);
    write(path, [...codex.begin(CAPTURED, T0), ...codex.call(1000, T0), ...codex.call(2, T0 + 1)], T0);
    await codex.poll(T0 + MINUTE);
    rmSync(path);
    write(path, [...codex.begin(CAPTURED, T0), ...codex.call(2, T0 + 1)], T0 + 2 * MINUTE);
    await codex.poll(T0 + 3 * MINUTE);
    lose();
    await codex.poll(T0 + 4 * MINUTE);
    const moved = path.replace("/12/01/", "/12/02/");
    write(moved, [...codex.begin(CAPTURED, T0), ...codex.call(2, T0 + 1), ...codex.call(3, T0 + 5 * MINUTE)], T0 + 5 * MINUTE);
    await codex.poll(T0 + 6 * MINUTE);
    expect(stored("tool.call")).toBe(4);
  });

  it("is given up when other rows stand where stored ones stood", async () => {
    const path = codex.file(CAPTURED);
    write(path, [...codex.begin(CAPTURED, T0), ...codex.call(1, T0)], T0);
    await codex.poll(T0 + MINUTE);
    await codex.poll(T0 + 60 * MINUTE);
    lose();
    await codex.poll(T0 + 300 * MINUTE);
    rmSync(path);
    write(path, [...codex.begin(CAPTURED, T0), ...codex.call(2, T0 + 301 * MINUTE)], T0 + 301 * MINUTE);
    await codex.poll(T0 + 302 * MINUTE);
    expect(vi.mocked(console.error).mock.calls.flat().join()).toContain("was cut since");
  });
});

it("reads an antigravity transcript on that holds a call without a name", async () => {
  const tool = TOOLS[1]!;
  const path = tool.file(CAPTURED);
  const odd = { type: "PLANNER_RESPONSE", step_index: 1, created_at: iso(T0), tool_calls: [{ args: {} }, { name: "view_file", args: {} }] };
  write(path, [...tool.begin(CAPTURED, T0), odd, { type: "USER_INPUT", step_index: 2, created_at: iso(T0) }], T0);
  await tool.poll(T0 + MINUTE);
  expect(stored("tool.call")).toBe(1);
  rmSync(join(root, tool.state));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await tool.poll(T0 + 300 * MINUTE);
  write(path, tool.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
  await tool.poll(T0 + 302 * MINUTE);
  expect(stored("tool.call")).toBe(3);
});

it("reads the recorded rollouts on after the loss, also one whose script ran a command", async () => {
  const folder = fileURLToPath(new URL("fixtures/codex-rollouts", import.meta.url));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const failed = vi.spyOn(console, "error").mockImplementation(() => {});
  const names = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  const start = Date.parse("2026-12-24T05:28:00.000Z");
  const place = (name: string) => join(root, "sessions", name);
  await sweepCodexRollouts(iso(start));
  for (const name of names) {
    writeFileSync(place(name), readFileSync(join(folder, name)));
    utimesSync(place(name), start / 1000, start / 1000);
  }
  await sweepCodexRollouts(iso(start + 10 * MINUTE));
  rmSync(join(root, "codex-tail.json"));
  await sweepCodexRollouts(iso(start + 300 * MINUTE));
  const at = start + 301 * MINUTE;
  for (const name of names) write(place(name), [{ timestamp: iso(at), type: "event_msg", payload: { type: "user_message", message: "on" } }], at);
  await sweepCodexRollouts(iso(at + MINUTE));
  expect(failed).not.toHaveBeenCalled();
  for (const name of names) expect(stored("session.prompt", name.slice(-42, -6))).toBeGreaterThan(1);
});

describe.each(TOOLS)("a $name transcript whose end was cut off", (tool) => {
  it.each([
    ["is given up when a poll finds it so", 3, 4, "not reading on"],
    ["is read on when another row took the place first", 300, 6, "stored rows of"],
  ])("%s, with a line in the log", async (_, minutes, calls, line) => {
    const path = tool.file(CAPTURED);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1), ...tool.call(2, T0 + 2)], T0);
    await tool.poll(T0 + MINUTE);
    rmSync(join(root, tool.state));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = vi.spyOn(console, "error").mockImplementation(() => {});
    rmSync(path);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)], T0);
    await tool.poll(T0 + minutes * MINUTE);
    write(path, tool.call(3, T0 + (minutes + 1) * MINUTE), T0 + (minutes + 1) * MINUTE);
    await tool.poll(T0 + (minutes + 2) * MINUTE);
    write(path, tool.call(4, T0 + (minutes + 3) * MINUTE), T0 + (minutes + 3) * MINUTE);
    await tool.poll(T0 + (minutes + 4) * MINUTE);
    expect(stored("tool.call")).toBe(calls);
    expect(failed.mock.calls.flat().join()).toContain(line);
  });
});

it("counts a refused patch after the loss as it was counted before", async () => {
  const codex = TOOLS[0]!;
  const path = codex.file(CAPTURED);
  const row = (at: number, payload: object) => ({ timestamp: iso(at), type: "response_item", payload });
  const receipts = async (lose: boolean) => {
    write(path, [
      ...codex.begin(CAPTURED, T0),
      ...codex.call(1, T0 + 1),
      row(T0 + 2, { type: "custom_tool_call", name: "apply_patch", call_id: "no", input: "" }),
      row(T0 + 3, { type: "custom_tool_call_output", call_id: "no", output: "Exit code: 1\nrefused" }),
    ], T0);
    await codex.poll(T0 + MINUTE);
    await codex.poll(T0 + 60 * MINUTE);
    if (lose) rmSync(join(root, codex.state));
    const late = T0 + 30 * 60 * MINUTE;
    await codex.poll(late);
    write(path, codex.call(4, late), late);
    await codex.poll(late + MINUTE);
    await codex.poll(late + 60 * MINUTE);
    const history = openLocalHistory(root);
    try {
      const { payload_json } = history
        .prepare("SELECT payload_json FROM local_event WHERE kind = 'session.integrity' ORDER BY at DESC LIMIT 1")
        .get() as { payload_json: string };
      const { eventId: _, ...receipt } = JSON.parse(payload_json);
      return receipt;
    } finally {
      history.close();
    }
  };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const kept = await receipts(false);
  rmSync(root, { recursive: true });
  mkdirSync(join(root, "sessions"), { recursive: true });
  expect(await receipts(true)).toEqual(kept);
});

it("gives a cut copy of a codex rollout up beside the whole one", async () => {
  const tool = TOOLS[0]!;
  const path = tool.file(CAPTURED);
  const copy = path.replace("/12/01/", "/12/02/");
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
  write(copy, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + MINUTE);
  rmSync(join(root, tool.state));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await tool.poll(T0 + 300 * MINUTE);
  const before = stored("tool.call");
  write(path, tool.call(3, T0 + 301 * MINUTE), T0 + 301 * MINUTE);
  await tool.poll(T0 + 302 * MINUTE);
  write(copy, tool.call(4, T0 + 303 * MINUTE), T0 + 303 * MINUTE);
  await tool.poll(T0 + 304 * MINUTE);
  expect(stored("tool.call")).toBe(before + 2);
});

it.each(TOOLS)("stores no row of a cut $name transcript twice when it went away and came back", async (tool) => {
  const path = tool.file(CAPTURED);
  const away = join(root, "away.jsonl");
  await tool.poll(T0);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + MINUTE);
  rmSync(path);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2)], T0 + 2 * MINUTE);
  await tool.poll(T0 + 2 * MINUTE);
  write(path, [...tool.call(3, T0 + 3 * MINUTE), ...tool.call(4, T0 + 3 * MINUTE)], T0 + 3 * MINUTE);
  await tool.poll(T0 + 3 * MINUTE);
  const before = stored("tool.call");
  vi.spyOn(console, "error").mockImplementation(() => {});
  renameSync(path, away);
  await tool.poll(T0 + 4 * MINUTE);
  renameSync(away, path);
  await tool.poll(T0 + 5 * MINUTE);
  expect(stored("tool.call")).toBe(before);
});

it("stops looking through a large transcript when the daemon ends", async () => {
  const path = join(root, "large.jsonl");
  writeFileSync(path, `${"x".repeat(1023)}\n`.repeat(8 * 1024));
  const end = new AbortController();
  let looked = 0;
  const rowIds = () => {
    looked += 1;
    end.abort();
    return { times: [], ids: [] };
  };
  await rowsWrittenOver(root, CAPTURED, path, [], rowIds, end.signal);
  expect(looked).toBeLessThanOrEqual(1024);
});

describe.each(TOOLS)("a $name transcript with a row that is too long to read", (tool) => {
  async function poll(at: number): Promise<void> {
    await tool.poll(at);
  }

  it("is read on behind it, and says so once, also after the state is lost", async () => {
    const path = tool.file(CAPTURED);
    await poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0)], T0);
    await poll(T0 + MINUTE);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Half of it is there first.
    truncateSync(path, statSync(path).size + 65 * 1024 * 1024);
    await poll(T0 + 2 * MINUTE);
    truncateSync(path, statSync(path).size + 6 * 1024 * 1024);
    appendFileSync(path, "\n");
    write(path, tool.call(2, T0 + 3 * MINUTE), T0 + 3 * MINUTE);
    await poll(T0 + 3 * MINUTE);
    await poll(T0 + 4 * MINUTE);
    expect(stored("tool.call")).toBe(4);
    expect(said.mock.calls.flat().filter((line) => String(line).includes("too long to read"))).toHaveLength(1);

    rmSync(join(root, tool.state));
    await poll(T0 + 5 * MINUTE);
    write(path, tool.call(3, T0 + 6 * MINUTE), T0 + 6 * MINUTE);
    await poll(T0 + 6 * MINUTE);
    await poll(T0 + 7 * MINUTE);
    await poll(T0 + 90 * MINUTE);
    expect(stored("tool.call")).toBe(6);
    expect(stored("session.start")).toBe(1);
    // What the long row held is not known, so nothing claims to have counted the session.
    expect(stored("session.integrity")).toBe(0);
  });
});

it("gathers no row that is too long for a tailer to read, and the one behind it", async () => {
  const path = join(root, "large.jsonl");
  writeFileSync(path, "");
  truncateSync(path, 65 * 1024 * 1024);
  appendFileSync(path, "\n{}\n");
  let looked = 0;
  const rowIds = () => {
    looked += 1;
    return { times: [], ids: [] };
  };
  await rowsWrittenOver(root, CAPTURED, path, [], rowIds);
  expect(looked).toBe(1);
});

it("stores no patch again that seorak 0.3.0 stored as one call, when its rollout moved away and back", async () => {
  const codex = TOOLS[0]!;
  const path = codex.file(CAPTURED);
  const rows = codex.begin(CAPTURED, T0);
  await codex.poll(T0);
  write(path, rows, T0);
  await codex.poll(T0 + MINUTE);
  const patch = {
    kind: "tool.call" as const, sessionId: CAPTURED, toolName: "ApplyPatch", at: iso(T0 + 1),
    eventId: codexRolloutEventId(CAPTURED, basename(path), jsonl(rows).length),
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0,
  };
  await appendEvents([patch]);
  renameSync(path, join(root, "away.jsonl"));
  await codex.poll(T0 + 2 * MINUTE);
  renameSync(join(root, "away.jsonl"), path);
  write(path, [...codex.call(1, T0 + 1), ...codex.call(2, T0 + 2 * MINUTE)], T0 + 2 * MINUTE);
  await codex.poll(T0 + 3 * MINUTE);
  expect(stored("tool.call")).toBe(1 + 2);
});

it.each(TOOLS)("reads a cut $name transcript on that went away and came back", async (tool) => {
  const path = tool.file(CAPTURED);
  const away = join(root, "away.jsonl");
  await tool.poll(T0);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + MINUTE);
  rmSync(path);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), ...tool.call(3, T0 + 2 * MINUTE)], T0 + 2 * MINUTE);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await tool.poll(T0 + 2 * MINUTE);
  const before = stored("tool.call");
  renameSync(path, away);
  await tool.poll(T0 + 3 * MINUTE);
  renameSync(away, path);
  await tool.poll(T0 + 4 * MINUTE);
  write(path, tool.call(4, T0 + 5 * MINUTE), T0 + 5 * MINUTE);
  await tool.poll(T0 + 6 * MINUTE);
  expect(before).toBe(6);
  expect(stored("tool.call")).toBe(8);
});

describe.each(TOOLS)("a $name transcript that a copy goes on for", (tool) => {
  const rewrite = (path: string, rows: unknown[], at: number) => {
    rmSync(path, { force: true });
    write(path, rows, at);
  };
  const quiet = () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    return vi.spyOn(console, "error").mockImplementation(() => {});
  };
  const began = () => [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)];

  it("is stored once when the copy was cut and came back to the first place", async () => {
    const path = tool.file(CAPTURED);
    const copy = tool.elsewhere(path);
    quiet();
    await tool.poll(T0);
    write(path, began(), T0);
    await tool.poll(T0 + MINUTE);
    write(copy, began(), T0);
    await tool.poll(T0 + 2 * MINUTE);
    rmSync(path);
    await tool.poll(T0 + 3 * MINUTE);
    const kept = tool.call(2, T0 + 4 * MINUTE);
    write(copy, [...kept, ...tool.call(3000, T0 + 4 * MINUTE + 1), ...tool.call(4000, T0 + 4 * MINUTE + 2)], T0 + 4 * MINUTE);
    await tool.poll(T0 + 4 * MINUTE + 5);
    const now = [...began(), ...kept, ...tool.call(5, T0 + 5 * MINUTE), ...tool.call(6, T0 + 5 * MINUTE + 1)];
    rewrite(copy, now, T0 + 5 * MINUTE + 1);
    await tool.poll(T0 + 6 * MINUTE);
    const before = stored("tool.call");
    rmSync(copy);
    write(path, now, T0 + 5 * MINUTE + 1);
    await tool.poll(T0 + 7 * MINUTE);
    expect(before).toBe(12);
    expect(stored("tool.call")).toBe(before);
  });

  it("is seen to be cut when a row that is too long to read was the last one", async () => {
    const path = tool.file(CAPTURED);
    const failed = quiet();
    await tool.poll(T0);
    const long = { type: "GENERIC", padding: "x".repeat(64 * 1024 * 1024) };
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2), long], T0);
    for (let i = 1; i < 4; i += 1) await tool.poll(T0 + i * MINUTE);
    const now = [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), long];
    for (let n = 5; n < 9; n += 1) now.push(...tool.call(n, T0 + 5 * MINUTE + n));
    rewrite(path, now, T0 + 5 * MINUTE + 9);
    for (let i = 6; i < 9; i += 1) await tool.poll(T0 + i * MINUTE);
    expect(failed.mock.calls.flat().join()).toContain("was cut or replaced");
    expect(stored("tool.call")).toBe(12);
  });

  it("is read on when it was cut and comes back beside a copy that has less", async () => {
    const path = tool.file(CAPTURED);
    quiet();
    await tool.poll(T0);
    write(path, began(), T0);
    write(tool.elsewhere(path), began(), T0);
    await tool.poll(T0 + MINUTE);
    write(path, [...tool.call(1000, T0 + 2 * MINUTE), ...tool.call(3, T0 + 2 * MINUTE + 1)], T0 + 2 * MINUTE);
    await tool.poll(T0 + 3 * MINUTE);
    rewrite(path, [...began(), ...tool.call(3, T0 + 2 * MINUTE + 1), ...tool.call(4, T0 + 4 * MINUTE)], T0 + 4 * MINUTE);
    await tool.poll(T0 + 5 * MINUTE);
    renameSync(path, join(root, "away"));
    await tool.poll(T0 + 6 * MINUTE);
    renameSync(join(root, "away"), path);
    write(path, tool.call(5, T0 + 7 * MINUTE), T0 + 7 * MINUTE);
    await tool.poll(T0 + 8 * MINUTE);
    expect(stored("tool.call")).toBe(10);
  });

  it("is read on in an older copy that was found beside it", async () => {
    const path = tool.file(CAPTURED);
    const copy = tool.elsewhere(path);
    const failed = quiet();
    await tool.poll(T0);
    write(path, [...began(), ...tool.call(2, T0 + 2)], T0);
    await tool.poll(T0 + MINUTE);
    write(copy, began(), T0 + MINUTE);
    await tool.poll(T0 + 2 * MINUTE);
    rmSync(path);
    await tool.poll(T0 + 3 * MINUTE);
    // The first of these stands where the first transcript had a row, and is taken for that one.
    write(copy, [...tool.call(30000, T0 + 4 * MINUTE), ...tool.call(4, T0 + 4 * MINUTE + 1)], T0 + 4 * MINUTE);
    await tool.poll(T0 + 5 * MINUTE);
    expect(failed.mock.calls.flat().join()).not.toContain("not reading on");
    expect(stored("tool.call")).toBe(6);
  });

  it("is not read on in a copy when an old build cannot tell whether the first was cut", async () => {
    const copy = tool.elsewhere(tool.file(CAPTURED));
    const path = tool.file(CAPTURED);
    quiet();
    await tool.poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2), ...tool.call(3, T0 + 3)], T0);
    await tool.poll(T0 + MINUTE);
    const state = JSON.parse(readFileSync(join(root, tool.state), "utf8"));
    delete state.files[path].mark;
    writeFileSync(join(root, tool.state), JSON.stringify(state));
    const cut = [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), ...tool.call(3, T0 + 3)];
    rewrite(path, cut, T0 + 2 * MINUTE);
    write(copy, cut, T0 + 2 * MINUTE);
    write(path, [...tool.call(4, T0 + 2 * MINUTE), ...tool.call(5, T0 + 2 * MINUTE + 1)], T0 + 2 * MINUTE);
    await tool.poll(T0 + 3 * MINUTE);
    const history = openLocalHistory(root);
    const times = history.prepare("SELECT at, COUNT(*) AS n FROM local_event WHERE kind = 'tool.call' GROUP BY at").all() as { n: number }[];
    history.close();
    expect(times.every((row) => row.n === 2)).toBe(true);
  });

  it("is not read on in a copy of a cut one that the daemon has not seen cut", async () => {
    // Codex reads its folders in their order, so the copy comes first.
    const copy = tool.file(CAPTURED);
    const path = tool.elsewhere(copy);
    quiet();
    await tool.poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2), ...tool.call(3, T0 + 3)], T0);
    await tool.poll(T0 + MINUTE);
    const cut = [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2)];
    rewrite(path, [...cut, ...tool.call(3, T0 + 3)], T0 + MINUTE);
    write(copy, cut, T0 + MINUTE);
    await tool.poll(T0 + 2 * MINUTE);
    expect(stored("tool.call")).toBe(6);
  });
});

it("reads an antigravity transcript on that was written off and away at the first poll", async () => {
  const tool = TOOLS[1]!;
  const path = tool.file(CAPTURED);
  const folder = join(root, "agy");
  await tool.poll(T0);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)], T0);
  await tool.poll(T0 + MINUTE);
  const state = JSON.parse(readFileSync(join(root, tool.state), "utf8"));
  Object.assign(state.files[path], { skip: true, sessionId: null, startOffset: null, startEmitted: false });
  delete state.askedForSkipped;
  writeFileSync(join(root, tool.state), JSON.stringify(state));
  renameSync(folder, `${folder}.away`);
  await tool.poll(T0 + 2 * MINUTE);
  renameSync(`${folder}.away`, folder);
  write(path, tool.call(2, T0 + 3 * MINUTE), T0 + 3 * MINUTE);
  await tool.poll(T0 + 4 * MINUTE);
  expect(stored("tool.call")).toBe(4);
});

it("takes a damaged entry out of antigravity-tail.json at the next poll", async () => {
  const tool = TOOLS[1]!;
  const path = tool.file(CAPTURED);
  await tool.poll(T0);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)], T0);
  await tool.poll(T0 + MINUTE);
  await tool.poll(T0 + 61 * MINUTE);
  const state = JSON.parse(readFileSync(join(root, tool.state), "utf8"));
  state.activatedAt = iso(T0 + 120 * MINUTE);
  state.files[path].offset = 1.5;
  writeFileSync(join(root, tool.state), JSON.stringify(state));
  await tool.poll(T0 + 180 * MINUTE);
  expect(readFileSync(join(root, tool.state), "utf8")).not.toContain('"offset":1.5');
});

describe("a recorded rollout that goes on", () => {
  const folder = fileURLToPath(new URL("fixtures/codex-rollouts", import.meta.url));

  /** Everything the history says when `lose` happens after the first `count` rows. */
  async function told(name: string, count: number, lose: (path: string, at: number) => Promise<void>) {
    rmSync(root, { recursive: true });
    const path = join(root, "sessions", name);
    mkdirSync(dirname(path), { recursive: true });
    const lines = readFileSync(join(folder, name), "utf8").split(/(?<=\n)/);
    const at = Date.parse((JSON.parse(lines[count]!) as { timestamp: string }).timestamp);
    const put = (rows: string[], when: number) => {
      appendFileSync(path, rows.join(""));
      utimesSync(path, when / 1000, when / 1000);
    };
    await sweepCodexRollouts(iso(at - 60 * MINUTE));
    put(lines.slice(0, count), at);
    await sweepCodexRollouts(iso(at + 1_000));
    await lose(path, at + 2_000);
    await sweepCodexRollouts(iso(at + 3_000));
    put(lines.slice(count), at + 4_000);
    for (const later of [5_000, 6_000, 40 * MINUTE]) await sweepCodexRollouts(iso(at + later));
    const history = openLocalHistory(root);
    try {
      return history
        .prepare("SELECT kind, at, payload_json FROM local_event ORDER BY event_id")
        .all()
        .map((row) => ({ ...(row as Record<string, unknown>) }))
        // How often the running total was written depends on the polls. Its last value does not.
        .filter((row, _, all) => {
          const last = all.filter((other) => other.kind === row.kind).map((other) => String(other.at)).sort().at(-1);
          return !["session.tokens", "agent.quota"].includes(String(row.kind)) || row.at === last;
        });
    } finally {
      history.close();
    }
  }

  const LOSSES: [string, (path: string, at: number) => Promise<void>][] = [
    ["the state is lost", async () => rmSync(join(root, "codex-tail.json"))],
    ["it goes to the archive and comes back", async (path, at) => {
      renameSync(path, `${path}.away`);
      await sweepCodexRollouts(iso(at));
      renameSync(`${path}.away`, path);
    }],
  ];

  it.each(readdirSync(folder).filter((name) => name.endsWith(".jsonl")).flatMap((name) => LOSSES.map(([how, lose]) => ({ name, how, lose }))))(
    "tells the same after any row when $how: $name",
    async ({ name, lose }) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const failed = vi.spyOn(console, "error").mockImplementation(() => {});
      const count = readFileSync(join(folder, name), "utf8").trimEnd().split("\n").length;
      for (let row = 2; row < count; row += 3) {
        const kept = await told(name, row, async () => {});
        expect(kept.some((event) => event.kind === "session.integrity")).toBe(true);
        expect(await told(name, row, lose), `after ${row} rows`).toEqual(kept);
      }
      expect(failed).not.toHaveBeenCalled();
    },
  );
});

it.each(TOOLS)("reads a $name transcript on whose rows stand in their places under other times", async (tool) => {
  const path = tool.file(CAPTURED);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + MINUTE);
  rmSync(join(root, tool.state));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const failed = vi.spyOn(console, "error").mockImplementation(() => {});
  rmSync(path);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 5), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + 2 * MINUTE);
  write(path, tool.call(3, T0 + 3 * MINUTE), T0 + 3 * MINUTE);
  await tool.poll(T0 + 4 * MINUTE);
  expect(failed.mock.calls.flat().join()).toContain("were written over since");
  expect(stored("tool.call")).toBe(6);
});

describe.each(TOOLS)("a $name session that went on while the daemon stood still", (tool) => {
  it("is read to its end after the loss, though it is never resumed", async () => {
    const path = tool.file(CAPTURED);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)], T0);
    await tool.poll(T0 + MINUTE);
    expect(stored("tool.call")).toBe(2);
    write(path, tool.call(2, T0 + 10 * MINUTE), T0 + 10 * MINUTE);
    rmSync(join(root, tool.state));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await tool.poll(T0 + 300 * MINUTE);
    await tool.poll(T0 + 301 * MINUTE);
    expect(stored("tool.call")).toBe(4);
    expect(stored("session.integrity")).toBe(1);
  });
});

describe.each(TOOLS)("a $name transcript that went to another folder", (tool) => {
  const T = (minutes: number) => T0 + minutes * MINUTE;
  beforeEach(() => void vi.spyOn(console, "error").mockImplementation(() => {}));

  it("is read on once when a row was taken out on the way", async () => {
    const path = tool.file(CAPTURED);
    const moved = tool.elsewhere(path);
    await tool.poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
    await tool.poll(T(1));
    rmSync(path);
    write(moved, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), ...tool.call(3, T(2))], T(2));
    await tool.poll(T(3));
    expect(stored("tool.call")).toBe(6);
  });

  it("is stored once when a copy of the cut one stands there", async () => {
    const path = tool.file(CAPTURED);
    await tool.poll(T0);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
    await tool.poll(T(1));
    rmSync(path);
    write(path, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), ...tool.call(3, T(2))], T(2));
    await tool.poll(T(2));
    mkdirSync(dirname(tool.elsewhere(path)), { recursive: true });
    copyFileSync(path, tool.elsewhere(path));
    write(path, tool.call(4, T(3)), T(3));
    await tool.poll(T(3));
    expect(stored("tool.call")).toBe(8);
  });
});

it("stores a codex rollout once that lost a row and moved, with an older copy beside it", async () => {
  const codex = TOOLS[0]!;
  const path = codex.file(CAPTURED);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await codex.poll(T0);
  write(path, [...codex.begin(CAPTURED, T0), ...codex.call(1000, T0 + 1)], T0);
  copyFileSync(path, path.replace(".jsonl", " copy.jsonl"));
  await codex.poll(T0 + MINUTE);
  write(path, [...codex.call(2, T0 + 2), ...codex.call(3, T0 + 3)], T0 + MINUTE);
  await codex.poll(T0 + 2 * MINUTE);
  rmSync(path);
  const rest = [...codex.call(1000, T0 + 1), ...codex.call(3, T0 + 3), ...codex.call(4, T0 + 3 * MINUTE)];
  write(codex.elsewhere(path), [...codex.begin(CAPTURED, T0), ...rest], T0 + 3 * MINUTE);
  await codex.poll(T0 + 3 * MINUTE);
  expect(stored("tool.call")).toBe(8);
});

it("stores a codex patch once whose result was cut off before the rollout moved", async () => {
  const codex = TOOLS[0]!;
  const path = codex.file(CAPTURED);
  vi.spyOn(console, "error").mockImplementation(() => {});
  const asked = {
    timestamp: iso(T0 + 1), type: "response_item",
    payload: { type: "custom_tool_call", name: "apply_patch", call_id: "c1", input: "" },
  };
  await codex.poll(T0);
  write(path, [...codex.begin(CAPTURED, T0), asked, ...codex.call(1, T0 + 2)], T0);
  await codex.poll(T0 + MINUTE);
  expect(stored("tool.call")).toBe(2);
  rmSync(path);
  write(codex.elsewhere(path), [...codex.begin(CAPTURED, T0), asked, ...codex.call(2, T0 + 2 * MINUTE)], T0 + 2 * MINUTE);
  await codex.poll(T0 + 2 * MINUTE);
  await codex.poll(T0 + 30 * 60 * MINUTE);
  expect(stored("tool.call")).toBe(4);
});

it.each(TOOLS)("reads a $name transcript on once that came back without a row it had", async (tool) => {
  const path = tool.file(CAPTURED);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await tool.poll(T0);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1000, T0 + 1), ...tool.call(2, T0 + 2)], T0);
  await tool.poll(T0 + MINUTE);
  rmSync(path);
  await tool.poll(T0 + 2 * MINUTE);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(2, T0 + 2), ...tool.call(3, T0 + 3 * MINUTE)], T0 + 3 * MINUTE);
  await tool.poll(T0 + 3 * MINUTE);
  expect(stored("tool.call")).toBe(6);
  expect(Object.values(JSON.parse(readFileSync(join(root, tool.state), "utf8")).files)).toEqual([
    expect.not.objectContaining({ goneSince: expect.anything() }),
  ]);
});

describe.each([" (1)", ".sync-conflict-20261201-120000-ABCDEFG"])("a codex rollout with %j behind its UUID, stored by seorak 0.3.0", (suffix) => {
  const codex = TOOLS[0]!;
  const path = () => codex.file(CAPTURED).replace(".jsonl", `${suffix}.jsonl`);

  /** Stores the rows under the whole name of the file, as 0.3.0 did, and leaves its state. */
  beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const rows = [...codex.begin(CAPTURED, T0), ...codex.call(1, T0 + 1)];
    write(path(), rows, T0);
    await codex.poll(T0 + MINUTE);
    const history = openLocalHistory(root);
    const payloads = history.prepare("SELECT payload_json FROM local_event").all() as { payload_json: string }[];
    history.close();
    const patchOffset = jsonl(rows.slice(0, 1)).length;
    const places = (name: string) => [
      codexRolloutEventId(CAPTURED, name, 0),
      ...[0, 1].map((file) => codexEventId(CAPTURED, `${name}:${patchOffset}:patch:${file}`)),
    ];
    const renamed = new Map(places(basename(codex.file(CAPTURED))).map((id, n) => [id, places(basename(path()))[n]!]));
    const events = payloads.map((row) => JSON.parse(row.payload_json)).filter((event) => renamed.has(event.eventId));
    expect(events).toHaveLength(3);
    for (const name of ["history.sqlite", "history.sqlite-wal", "history.sqlite-shm", "events.jsonl"]) rmSync(join(root, name), { force: true });
    await appendEvents(events.map((event) => ({ ...event, eventId: renamed.get(event.eventId) })));
    const saved = JSON.parse(readFileSync(join(root, codex.state), "utf8"));
    for (const entry of Object.values<Record<string, unknown>>(saved.files)) delete entry.nameInIds;
    writeFileSync(join(root, codex.state), JSON.stringify(saved));
  });

  it.each<[string, () => string]>([
    ["when its state is lost", () => (rmSync(join(root, codex.state)), path())],
    ["when its state is lost once it was read on", () => path()],
    ["when it moves and its state is lost", () => {
      rmSync(join(root, codex.state));
      mkdirSync(dirname(codex.elsewhere(path())), { recursive: true });
      renameSync(path(), codex.elsewhere(path()));
      return codex.elsewhere(path());
    }],
  ])("is stored once %s", async (how, change) => {
    const file = change();
    write(file, codex.call(2, T0 + 2 * MINUTE), T0 + 2 * MINUTE);
    await codex.poll(T0 + 3 * MINUTE);
    if (how.includes("read on")) rmSync(join(root, codex.state));
    write(file, codex.call(3, T0 + 4 * MINUTE), T0 + 4 * MINUTE);
    await codex.poll(T0 + 5 * MINUTE);
    expect(stored("tool.call")).toBe(6);
    expect(stored("session.start")).toBe(1);
  });
});

it.each(TOOLS)("reads a recorded $name session on that an older build had written off", async (tool) => {
  const path = tool.file(CAPTURED);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  write(tool.file(NEVER), [...tool.begin(NEVER, T0 - 120 * MINUTE), ...tool.call(1, T0 - 120 * MINUTE)], T0 - 120 * MINUTE);
  write(path, [...tool.begin(CAPTURED, T0), ...tool.call(1, T0 + 1)], T0);
  await tool.poll(T0 + MINUTE);
  await tool.poll(T0 + 60 * MINUTE);
  const saved = JSON.parse(readFileSync(join(root, tool.state), "utf8"));
  delete saved.askedForSkipped;
  saved.files[path] = { ...saved.files[tool.file(NEVER)], offset: statSync(path).size };
  expect(saved.files[path].skip).toBe(true);
  writeFileSync(join(root, tool.state), JSON.stringify(saved));
  await tool.poll(T0 + 200 * MINUTE);
  write(path, tool.call(2, T0 + 300 * MINUTE), T0 + 300 * MINUTE);
  await tool.poll(T0 + 301 * MINUTE);
  expect(stored("tool.call")).toBe(4);
  expect(stored("tool.call", NEVER)).toBe(0);
});
