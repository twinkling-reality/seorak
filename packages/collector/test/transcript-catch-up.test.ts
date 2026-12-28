/**
 * A poll reads 500 rows of a transcript at most. A tailer says when it left rows behind that
 * the next look can read, and the daemon then looks again a second later instead of at its
 * next poll, until nothing is left.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pollAntigravityOnce } from "../src/antigravity-tailer.ts";
import { sweepCodexRollouts } from "../src/codex-tailer.ts";
import { pollOpenCodeOnce } from "../src/opencode-tailer.ts";
import { READ_WINDOW_CAP_BYTES } from "../src/tail-state.ts";
import { type Batch, readUntilCaughtUp } from "../src/transcript-catch-up.ts";

const AT = "2026-12-01T10:00:00.000Z";
const NOW = "2026-12-01T10:00:05.000Z";
const LONG_AGO = "2020-01-01T00:00:00.000Z";
const ID = "019f4ccd-0cea-7492-a137-e55d0be08fee";
const CAP = 500;

let sandbox: string;
let state: string;
beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-catch-up-"));
  state = join(sandbox, "state");
  mkdirSync(state);
  vi.stubEnv("SEORAK_DIR", state);
  vi.stubEnv("SEORAK_MOMENTUM", "0");
  vi.stubEnv("SEORAK_CODEX_DIR", join(sandbox, "codex"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(sandbox, { recursive: true, force: true });
});

interface Agent {
  /** The file that says how far the tailer has read. */
  cursors: string;
  /** Adds rows to the one open thread. */
  write(rows: number): void;
  /** Adds to the file of the thread. */
  writeText(text: string): void;
  poll(onRowsLeft: () => void, onHeldUp?: () => void): Promise<number>;
}

const lines = (row: object, rows: number) => `${JSON.stringify(row)}\n`.repeat(rows);

const AGENTS: Record<string, () => Agent> = {
  Codex: () => {
    const file = join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${ID}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    const row = (type: string, payload: object) => ({ timestamp: AT, type, payload });
    writeFileSync(file, lines(row("session_meta", { id: ID, cwd: sandbox, cli_version: "0.142.5" }), 1));
    writeFileSync(
      join(state, "codex-tail.json"),
      JSON.stringify({ version: 1, activatedAt: LONG_AGO, files: {} }),
    );
    return {
      cursors: "codex-tail.json",
      write: (rows) => appendFileSync(file, lines(row("event_msg", { type: "user_message", message: "x" }), rows)),
      writeText: (text) => appendFileSync(file, text),
      poll: (onRowsLeft, onHeldUp) => sweepCodexRollouts(NOW, undefined, onRowsLeft, onHeldUp),
    };
  },
  Antigravity: () => {
    const root = join(sandbox, "antigravity");
    const file = join(root, "brain", ID, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const row = { type: "USER_INPUT", created_at: AT };
    writeFileSync(file, lines(row, 1));
    return {
      cursors: "antigravity-tail.json",
      write: (rows) => appendFileSync(file, lines(row, rows)),
      writeText: (text) => appendFileSync(file, text),
      poll: (onRowsLeft, onHeldUp = () => {}) =>
        pollAntigravityOnce({
          antigravityDirs: [root], collectorDirectory: state, activatedAt: LONG_AGO, nowIso: NOW, onRowsLeft, onHeldUp,
        }),
    };
  },
  OpenCode: () => {
    const dbPath = join(sandbox, "opencode.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, version TEXT, parent_id TEXT,
        fork_session_id TEXT, time_created INTEGER, time_updated INTEGER, time_idle INTEGER, idle_outcome TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER,
        time_created INTEGER, data TEXT);
      INSERT INTO session_v2 VALUES ('ses_1', '${sandbox}', '2.6.7', NULL, NULL, ${Date.parse(AT)}, ${Date.parse(AT)}, NULL, NULL);
      INSERT INTO session_message VALUES ('m1', 'ses_1', 'user', 1, ${Date.parse(AT)}, '{}');
    `);
    db.close();
    let seq = 1;
    return {
      cursors: "opencode-tail.json",
      write: (rows) => {
        const writer = new DatabaseSync(dbPath);
        writer.exec("BEGIN");
        const insert = writer.prepare("INSERT INTO session_message VALUES (?, 'ses_1', 'user', ?, ?, '{}')");
        for (let at = 0; at < rows; at++) insert.run(`m${++seq}`, seq, Date.parse(AT));
        writer.exec("COMMIT");
        writer.close();
      },
      writeText: () => {},
      poll: (onRowsLeft, onHeldUp = () => {}) =>
        pollOpenCodeOnce({ dbPath, collectorDirectory: state, nowIso: NOW, onRowsLeft, onHeldUp }),
    };
  },
};

describe.each(Object.entries(AGENTS))("a %s thread", (_name, open) => {
  const look = async (agent: Agent): Promise<boolean> => {
    let left = false;
    await agent.poll(() => (left = true));
    return left;
  };
  const isHeldUp = async (agent: Agent): Promise<boolean> => {
    let heldUp = false;
    await agent.poll(() => {}, () => (heldUp = true));
    return heldUp;
  };

  it.each(["events.jsonl", "history.sqlite"])("says that its rows wait while %s cannot take them", async (file) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = open();
    mkdirSync(join(state, file));
    expect(await isHeldUp(agent)).toBe(true);
    rmSync(join(state, file), { recursive: true });
    expect(await isHeldUp(agent)).toBe(false);
  });

  it("that is longer than one batch says so until its last batch is read", async () => {
    const agent = open();
    agent.write(2 * CAP + 10);
    const looks: boolean[] = [];
    for (let at = 0; at < 4; at++) looks.push(await look(agent));
    expect(looks).toEqual([true, true, false, false]);
    agent.write(1);
    expect(await look(agent)).toBe(false);
  });

  it("whose rows cannot be stored does not say so, or the daemon would try each second", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const agent = open();
    agent.write(2 * CAP);
    mkdirSync(join(state, "events.jsonl")); // no log can be written here
    expect(await look(agent)).toBe(false);
    rmSync(join(state, "events.jsonl"), { recursive: true });
    expect(await look(agent)).toBe(true);
  });

  it("does not say so while its place cannot be saved, or each second would read the same rows", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const agent = open();
    await look(agent);
    agent.write(2 * CAP);
    expect(readdirSync(state)).toContain(agent.cursors);
    mkdirSync(join(state, `${agent.cursors}.tmp`));
    expect(await look(agent)).toBe(false);
    agent.write(2 * CAP);
    expect(await isHeldUp(agent)).toBe(true);
    rmSync(join(state, `${agent.cursors}.tmp`), { recursive: true });
    expect(await look(agent)).toBe(true);
  });
});

it.each([
  ["Antigravity", join("antigravity", "conversation_summaries.db")],
  ["OpenCode", "opencode.db"],
])("%s says that its rows wait while another program has its database", async (name, file) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const agent = AGENTS[name]!();
  const isHeldUp = async (): Promise<boolean> => {
    let heldUp = false;
    await agent.poll(() => {}, () => (heldUp = true));
    return heldUp;
  };
  const other = new DatabaseSync(join(sandbox, file));
  other.exec("CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY); BEGIN EXCLUSIVE");
  expect(await isHeldUp()).toBe(true);
  other.exec("COMMIT");
  other.close();
  expect(await isHeldUp()).toBe(false);
});

it.each(["Codex", "Antigravity"])("a %s thread says that rows are left behind one too long to read", async (name) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const agent = AGENTS[name]!();
  const looks: boolean[] = [];
  const look = async (): Promise<void> => {
    let left = false;
    await agent.poll(() => (left = true));
    looks.push(left);
  };
  await look();
  agent.writeText(`${"x".repeat(READ_WINDOW_CAP_BYTES + 1)}\n`);
  agent.write(1);
  await look();
  await look();
  expect(looks).toEqual([false, true, false]);
});

it("a Codex thread that ends in half a row is asked once more at most", async () => {
  const agent = AGENTS.Codex!();
  appendFileSync(join(sandbox, "codex", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${ID}.jsonl`), '{"half');
  const looks: boolean[] = [];
  for (let at = 0; at < 3; at++) await agent.poll(() => looks.push(true));
  expect(looks.length).toBeLessThanOrEqual(1);
});

describe("readUntilCaughtUp", () => {
  it("looks again after each pause while rows are left", async () => {
    const answers = [true, true, false];
    const at: number[] = [];
    await readUntilCaughtUp(async () => {
      at.push(performance.now());
      return { rowsLeft: answers.shift()!, isHeldUp: false };
    }, new AbortController().signal, 40);
    expect(at).toHaveLength(3);
    // A timer may fire a millisecond early by this clock.
    expect(at[1]! - at[0]!).toBeGreaterThan(38);
    expect(at[2]! - at[1]!).toBeGreaterThan(38);
  });

  it("says whether all rows are read", async () => {
    const read = (signal: AbortSignal, ...batches: Batch[]) =>
      readUntilCaughtUp(async () => batches.shift()!, signal, 1);
    const never = new AbortController().signal;
    const [behind, heldUp] = [{ rowsLeft: true, isHeldUp: true }, { rowsLeft: false, isHeldUp: true }];
    expect(await read(never, behind, { rowsLeft: false, isHeldUp: false })).toBe(true);
    expect(await read(never, behind, heldUp)).toBe(false);
    expect(await read(AbortSignal.abort(), behind)).toBe(false);
  });

  it.each(["in a look", "in the pause"])("ends at once when the daemon stops %s", async (when) => {
    const stop = new AbortController();
    let looks = 0;
    await readUntilCaughtUp(async () => {
      looks += 1;
      if (when === "in a look") stop.abort();
      else setTimeout(() => stop.abort(), 5);
      return { rowsLeft: true, isHeldUp: false };
    }, stop.signal, 60 * 60_000);
    expect(looks).toBe(1);
  });
});
