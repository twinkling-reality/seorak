/**
 * gemini-chat-cache.test.ts: a hook of Gemini CLI reads a finished chat file of a subagent
 * once, and the cache that allows it never changes a total.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readGeminiSessionTokens } from "../src/adapters/gemini-cli.ts";

const { reads } = vi.hoisted(() => ({ reads: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      reads.push(String(args[0]));
      return fs.readFileSync(...args);
    },
  };
});

const DAY = 24 * 60 * 60 * 1000;
const CACHE = "gemini-chat-usage.cache";

describe("the chat files of a Gemini CLI session's subagents", () => {
  let sandbox: string;
  let state: string;
  let chats: string;
  const savedDir = process.env.SEORAK_DIR;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-gemini-cache-"));
    state = join(sandbox, "state");
    chats = join(sandbox, ".gemini", "tmp", "private-project", "chats");
    mkdirSync(state);
    mkdirSync(chats, { recursive: true });
    process.env.SEORAK_DIR = state;
    vi.useFakeTimers({ toFake: ["Date"] });
    later(60_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedDir === undefined) delete process.env.SEORAK_DIR;
    else process.env.SEORAK_DIR = savedDir;
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** Goes on to `ms` after the present, so that a file written just now is an old one. */
  function later(ms: number): void {
    vi.useRealTimers();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: now + ms });
  }

  const reply = (id: string | undefined, input: number, model: string | undefined = "gemini-2.5-pro") => ({
    ...(id === undefined ? {} : { id }),
    type: "gemini",
    content: "private words",
    model,
    tokens: { input, output: 1, cached: 0 },
  });
  const text = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
  function writeMain(session: string, rows: object[]): string {
    const path = join(chats, `session-${session}.jsonl`);
    writeFileSync(path, text([{ sessionId: session }, ...rows]));
    return path;
  }
  function writeSubagent(session: string, name: string, rows: object[]): string {
    mkdirSync(join(chats, session), { recursive: true });
    const path = join(chats, session, `${name}.jsonl`);
    writeFileSync(path, text([{ sessionId: name }, ...rows]));
    return path;
  }
  /** What one hook reports, and which subagent files it read for that. */
  function hook(session = "s1", fallbackModel?: string) {
    reads.length = 0;
    const tokens = readGeminiSessionTokens(join(chats, `session-${session}.jsonl`), session, fallbackModel);
    return {
      tokens,
      input: tokens?.reduce((sum, model) => sum + model.inputTokens, 0),
      read: reads
        .filter((path) => path.startsWith(join(chats, session, "/")))
        .map((path) => path.slice(join(chats, session, "/").length, -".jsonl".length))
        .sort(),
    };
  }
  const cachePath = () => join(state, CACHE);

  it("are read once, and again only when they changed", () => {
    writeMain("s1", [reply("m1", 1)]);
    writeSubagent("s1", "a", [reply("a1", 10)]);
    writeSubagent("s1", "b", [reply("b1", 100)]);
    expect(hook()).toMatchObject({ input: 111, read: ["a", "b"] });
    expect(hook()).toMatchObject({ input: 111, read: [] });

    // The session's own file grows with every call and is no subagent's.
    writeMain("s1", [reply("m1", 1), reply("m2", 2)]);
    expect(hook()).toMatchObject({ input: 113, read: [] });

    writeSubagent("s1", "b", [reply("b1", 100), reply("b2", 200)]);
    writeSubagent("s1", "c", [reply("c1", 1_000)]);
    later(60_000);
    expect(hook()).toMatchObject({ input: 1_313, read: ["b", "c"] });
    expect(hook()).toMatchObject({ input: 1_313, read: [] });
  });

  it("are read again while they may still be written, whatever date they have", () => {
    writeMain("s1", [reply("m1", 1)]);
    const path = writeSubagent("s1", "a", [reply("a1", 10)]);
    later(1_000);
    expect(hook().read).toEqual(["a"]);
    expect(hook().read).toEqual(["a"]);
    utimesSync(path, new Date(0), new Date(0));
    expect(hook().read).toEqual(["a"]);
    later(10_000);
    expect(hook().read).toEqual(["a"]);
    expect(hook().read).toEqual([]);
  });

  it("are read again when another file of the same size and date takes their place", () => {
    writeMain("s1", [reply("m1", 1)]);
    const path = writeSubagent("s1", "a", [reply("a1", 10)]);
    utimesSync(path, new Date(1_000), new Date(1_000));
    expect(hook().input).toBe(11);

    const size = statSync(path).size;
    writeSubagent("s1", "a", [reply("a1", 20)]);
    utimesSync(path, new Date(1_000), new Date(1_000));
    expect(statSync(path).size).toBe(size);
    expect(hook()).toMatchObject({ input: 21, read: ["a"] });

    const other = join(sandbox, "other");
    writeFileSync(other, readFileSync(path, "utf8").replace("20", "30"));
    utimesSync(other, new Date(1_000), new Date(1_000));
    renameSync(other, path);
    expect(hook()).toMatchObject({ input: 31, read: ["a"] });
  });

  it("count a reply once that several of them hold, also when only one was read", () => {
    writeMain("s1", [reply("m1", 1)]);
    writeSubagent("s1", "a", [reply("shared", 10), reply("m1", 1)]);
    writeSubagent("s1", "b", [reply("b1", 100)]);
    expect(hook().input).toBe(111);

    writeSubagent("s1", "b", [reply("b1", 100), reply("shared", 10)]);
    later(60_000);
    expect(hook()).toMatchObject({ input: 111, read: ["b"] });
    expect(hook()).toMatchObject({ input: 111, read: [] });
  });

  it("give a reply without a model that of the hook that asks", () => {
    writeMain("s1", [reply("m1", 1)]);
    const { model: _, ...nameless } = reply("a1", 10);
    writeSubagent("s1", "a", [nameless]);
    for (const model of ["gemini-2.5-flash", "gemini-3-pro"]) {
      expect(hook("s1", model).tokens?.find((used) => used.model === model)?.inputTokens).toBe(10);
    }
    expect(hook().read).toEqual([]);
  });

  it("give the same total with a cache, without one and with a damaged one, while they change", () => {
    const damages: [string, () => void][] = [
      ["kept", () => {}],
      ["missing", () => rmSync(cachePath(), { force: true })],
      ["empty", () => writeFileSync(cachePath(), "")],
      ["no text", () => writeFileSync(cachePath(), Buffer.from([0xff, 0, 0x0a, 0xfe]))],
      ["cut off", () => writeFileSync(cachePath(), readFileSync(cachePath(), "utf8").slice(0, -9))],
      ["mixed of two", () => {
        const kept = readFileSync(cachePath(), "utf8");
        writeFileSync(cachePath(), kept.slice(0, 90) + "0" + kept.slice(91));
      }],
      ["with another count", () =>
        writeFileSync(cachePath(), readFileSync(cachePath(), "utf8").replace(/,(\d+),1,0\]/, ",9$1,1,0]"))],
      ["a folder", () => {
        rmSync(cachePath(), { force: true });
        mkdirSync(cachePath());
      }],
    ];
    const steps: (() => void)[] = [
      () => writeMain("s1", [reply("m1", 1), reply("both", 5)]),
      () => writeSubagent("s1", "a", [reply("a1", 10), reply("both", 7), reply(undefined, 3)]),
      () => writeSubagent("s1", "b", [reply("a1", 20, "gemini-2.5-flash"), reply(undefined, 4)]),
      () => {},
      () => writeSubagent("s1", "a", [reply("a1", 90), reply("a2", 11)]),
      () => writeSubagent("s1", "c", []),
      () => writeFileSync(join(chats, "s1", "c.jsonl"), '{"sessionId":"c","ki'),
      () => unlinkSync(join(chats, "s1", "b.jsonl")),
      () => writeSubagent("s1", "b", [reply("an id of many words", 6)]),
      () => writeFileSync(join(chats, "s1", "c.jsonl"), Buffer.alloc(33 * 1024 * 1024, " ")),
      () => writeSubagent("s1", "c", [reply("c1", 8)]),
    ];
    const answersWith = (damage: () => void, isWarm: boolean) => {
      rmSync(chats, { recursive: true, force: true });
      rmSync(cachePath(), { recursive: true, force: true });
      mkdirSync(chats, { recursive: true });
      const answers: unknown[] = [];
      for (const step of steps) {
        step();
        later(60_000);
        if (isWarm) hook();
        // The damage is done to what the hook before left.
        if (existsSync(cachePath()) && statSync(cachePath()).isFile()) damage();
        answers.push(hook().tokens);
      }
      return answers;
    };
    // Where nothing can be stored, every hook reads all files.
    process.env.SEORAK_DIR = join(sandbox, "not-there");
    const right = answersWith(() => {}, false);
    process.env.SEORAK_DIR = state;
    expect(new Set(right.map((answer) => JSON.stringify(answer))).size).toBeGreaterThan(6);
    for (const [how, damage] of damages) {
      expect(answersWith(damage, false), how).toEqual(right);
      expect(answersWith(damage, true), `${how}, asked twice`).toEqual(right);
    }
  });

  it("are read again when the cache is of another version", async () => {
    writeMain("s1", [reply("m1", 1)]);
    writeSubagent("s1", "a", [reply("a1", 10)]);
    hook();
    const { createHash } = await import("node:crypto");
    const body = readFileSync(cachePath(), "utf8").split("\n")[1]!.replace('"version":1', '"version":0');
    writeFileSync(cachePath(), `${createHash("sha256").update(body).digest("hex")}\n${body}`);
    expect(hook()).toMatchObject({ input: 11, read: ["a"] });
    expect(hook().read).toEqual([]);
  });

  it("leave neither their words nor their paths in the cache, which only its owner reads", () => {
    writeMain("s1", [reply("m1", 1)]);
    writeSubagent("s1", "agent-name", [reply("a1", 10)]);
    writeSubagent("s1", "b", [reply("a secret in place of an id", 100)]);
    expect(hook().input).toBe(111);
    expect(hook().read).toEqual(["b"]);

    const kept = readFileSync(cachePath(), "utf8");
    expect(kept).toContain('"a1"');
    expect(kept).not.toMatch(/private|agent-name|secret|chats|s1/);
    expect(statSync(cachePath()).mode & 0o777).toBe(0o600);
  });

  it("make no file for a session without them, nor a folder that a purge took away", () => {
    writeMain("s1", [reply("m1", 1)]);
    expect(hook().input).toBe(1);
    expect(existsSync(cachePath())).toBe(false);

    writeSubagent("s1", "a", [reply("a1", 10)]);
    rmSync(state, { recursive: true });
    later(60_000);
    expect(hook().input).toBe(11);
    expect(existsSync(state)).toBe(false);
  });

  it("are not written through a link that stands in place of the cache", () => {
    const target = join(sandbox, "target");
    writeFileSync(target, "mine");
    symlinkSync(target, cachePath());
    writeMain("s1", [reply("m1", 1)]);
    writeSubagent("s1", "a", [reply("a1", 10)]);
    expect(hook().input).toBe(11);
    expect(readFileSync(target, "utf8")).toBe("mine");
  });

  it("are forgotten a week after the last hook of their session, and when they are gone", () => {
    for (const session of ["s1", "s2"]) {
      writeMain(session, [reply("m1", 1)]);
      writeSubagent(session, "a", [reply(`${session}-a`, 10)]);
      writeSubagent(session, "b", [reply(`${session}-b`, 10)]);
      hook(session);
    }
    expect(readFileSync(cachePath(), "utf8")).toMatch(/s1-a.*s1-b|s2-a.*s2-b/);

    later(5 * DAY);
    unlinkSync(join(chats, "s1", "b.jsonl"));
    expect(hook("s1").read).toEqual([]);
    later(9 * DAY);
    expect(hook("s1").read).toEqual([]);
    const kept = readFileSync(cachePath(), "utf8");
    expect(kept).toContain("s1-a");
    expect(kept).not.toMatch(/s1-b|s2/);
  });

  it("fill the cache up to its limit and no further", () => {
    const many = (name: string) => Array.from({ length: 4_000 }, (_, n) => reply(`${name}-${n}-${"x".repeat(36)}`, 1));
    for (const session of ["s1", "s2"]) {
      writeMain(session, [reply("m1", 1)]);
      for (const name of ["a", "b", "c", "d"]) writeSubagent(session, name, many(name));
      later(60_000);
      expect(hook(session).input).toBe(16_001);
      expect(statSync(cachePath()).size).toBeLessThan(1_010_000);
    }
    // The session that was asked for last is the one that is kept.
    expect(hook("s2").read.length).toBeLessThan(4);
    const before = statSync(cachePath(), { bigint: true }).ctimeNs;
    expect(hook("s2").input).toBe(16_001);
    expect(statSync(cachePath(), { bigint: true }).ctimeNs).toBe(before);
  });

  // Root reads a file whatever its mode says.
  it.skipIf(process.getuid?.() === 0)("give no total once one of them cannot be read any more", () => {
    writeMain("s1", [reply("m1", 1)]);
    const path = writeSubagent("s1", "a", [reply("a1", 10)]);
    expect(hook().input).toBe(11);
    chmodSync(path, 0o000);
    expect(hook().tokens).toBeUndefined();
  });
});
