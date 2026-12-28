/*
 * The SDK readers of the repo salt (TypeScript and Python) read it exactly as
 * the collector does (src/salt.ts over src/actions/regular-file.ts).
 * They cannot import that reader (each SDK is one file with no dependency), so
 * the first block runs one table of salt files through all three, each in a
 * process of its own, and fails when any one of them answers differently.
 *
 * The blocks after it stage what a table of real files cannot: another user's
 * ownership as lstat or fstat answers it, a lost race for the hard link, a
 * volume with no hard links, a file swapped after it was looked at. For the
 * TypeScript SDK they are staged by replacing node:fs for this file's imports;
 * for the Python SDK, by replacing the same calls on `os` inside the spawned
 * script. Every file is real, in a temp folder this file removes.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SeorakIngestError, readOrCreateRepoSalt } from "../sdk/seorak-ingest.ts";
import { readOrCreateSalt } from "../src/git.ts";

const staged = vi.hoisted(() => ({
  /** What linkSync does: put another process's salt in place first, or answer that hard links are not supported. */
  link: null as null | "race" | "unsupported" | "unsupported_race",
  winner: "",
  foreignLink: null as string | null,
  foreignFile: null as string | null,
  /** Run once, right after the first lstat of `lookedAt`. */
  lookedAt: null as string | null,
  afterLook: null as null | (() => void),
  fchmodFails: false,
  readFails: false,
  /** Each write takes at most ten bytes, so only a writer that goes on writes it all. */
  shortWrites: false,
  /** Making the temp file answers that its name is taken. */
  tempExists: false,
  /** lstat and fstat answer uid 0 for everything, as a platform with no user ids does. */
  uidZero: false,
  /** Every exclusive create of a whole file by path: the in-place create of the salt. */
  inPlace: [] as string[],
  opened: new Map<number, string>(),
  opens: [] as Array<{ path: string; flags: unknown }>,
  calls: [] as string[],
  atLink: null as null | { text: string; mode: number },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const foreign = (stats: Stats): Stats => Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as Stats, stats, { uid: stats.uid + 1 });
  return {
    ...actual,
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      if (staged.tempExists && basename(String(args[0])).startsWith(".repo-salt.tmp-")) {
        throw Object.assign(new Error("EEXIST: file already exists, open"), { code: "EEXIST" });
      }
      const descriptor = actual.openSync(...args);
      staged.opened.set(descriptor, String(args[0]));
      staged.opens.push({ path: String(args[0]), flags: args[1] });
      return descriptor;
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      const options = args[2];
      if (typeof options === "object" && options !== null && options.flag === "wx") staged.inPlace.push(String(args[0]));
      actual.writeFileSync(...args);
    },
    fsyncSync: (descriptor: number) => {
      staged.calls.push(`fsync ${basename(staged.opened.get(descriptor) ?? "?")}`);
      actual.fsyncSync(descriptor);
    },
    linkSync: (from: string, to: string) => {
      staged.calls.push(`link ${basename(from)}`);
      staged.atLink = { text: actual.readFileSync(from, "utf8"), mode: actual.statSync(from).mode & 0o777 };
      if (staged.link === "race" || staged.link === "unsupported_race") actual.writeFileSync(to, staged.winner, { flag: "wx", mode: 0o600 });
      if (staged.link === "unsupported" || staged.link === "unsupported_race") {
        throw Object.assign(new Error("ENOTSUP: operation not supported on socket, link"), { code: "ENOTSUP" });
      }
      actual.linkSync(from, to);
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      staged.calls.push("chmod");
      actual.chmodSync(...args);
    },
    fchmodSync: (...args: Parameters<typeof actual.fchmodSync>) => {
      staged.calls.push("fchmod");
      if (staged.fchmodFails) throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), { code: "EPERM" });
      actual.fchmodSync(...args);
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      const stats = actual.lstatSync(...args) as Stats;
      const path = String(args[0]);
      if (path === staged.lookedAt && staged.afterLook !== null) {
        const swap = staged.afterLook;
        staged.afterLook = null;
        swap();
      }
      if (staged.uidZero) return Object.assign(foreign(stats), { uid: 0 });
      return path === staged.foreignLink ? foreign(stats) : stats;
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      const stats = actual.fstatSync(...args) as Stats;
      if (staged.uidZero) return Object.assign(foreign(stats), { uid: 0 });
      return staged.opened.get(args[0]) === staged.foreignFile ? foreign(stats) : stats;
    },
    closeSync: (descriptor: number) => {
      actual.closeSync(descriptor);
      staged.opened.delete(descriptor);
    },
    readSync: (...args: unknown[]) => {
      if (staged.readFails) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" });
      return (actual.readSync as (...all: unknown[]) => number)(...args);
    },
    writeSync: (...args: unknown[]) => {
      const write = actual.writeSync as (...all: unknown[]) => number;
      const [descriptor, bytes, offset, length] = args;
      return staged.shortWrites && typeof length === "number" ? write(descriptor, bytes, offset, Math.min(length, 10)) : write(...args);
    },
  };
});

const HERE = dirname(fileURLToPath(import.meta.url));
const SDK_DIR = join(HERE, "..", "sdk");
const HEX = /^[0-9a-f]{64}$/;
const SEEDED = "deadbeef".repeat(8);
const OTHER = "feedface".repeat(8);
const mode = (path: string): number => statSync(path).mode & 0o777;
const temps = (folder: string): string[] => readdirSync(folder).filter((name) => name.startsWith(".repo-salt.tmp-"));
const seed = (folder: string, text: string | Buffer, fileMode = 0o600): void => {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "repo-salt"), text);
  chmodSync(join(folder, "repo-salt"), fileMode);
};
const fifo = (path: string): void => {
  execFileSync("/usr/bin/mkfifo", [path]);
};

// ---------------------------------------------------------------------------
// One table, three readers
// ---------------------------------------------------------------------------

type Outcome =
  /** The file's salt, as it stands on disk. */
  | { kind: "disk"; salt: string }
  /** A new salt, now in the file, owner-only. */
  | { kind: "created" }
  /** A salt of the process's own: nothing on disk gives it, and nothing on disk is changed to hold it. */
  | { kind: "own" };

interface SaltCase {
  name: string;
  /** Put the case in place. `folder` is the state folder, which does not exist yet. */
  build: (folder: string) => void;
  outcome: Outcome;
  /** What the folder must look like after the reader ran. */
  after?: (folder: string) => void;
  /** The state folder to read, when it is not `folder` itself. */
  stateDir?: (folder: string) => string;
}

const CASES: SaltCase[] = [
  {
    name: "an owner-only salt",
    build: (folder) => seed(folder, SEEDED),
    outcome: { kind: "disk", salt: SEEDED },
    after: (folder) => {
      expect(readFileSync(join(folder, "repo-salt"), "utf8")).toBe(SEEDED);
      expect(mode(join(folder, "repo-salt"))).toBe(0o600);
    },
  },
  { name: "a salt with a trailing newline", build: (folder) => seed(folder, `${SEEDED}\n`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "a salt with a trailing CRLF", build: (folder) => seed(folder, `${SEEDED}\r\n`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "a salt of exactly 4,096 bytes", build: (folder) => seed(folder, "ab".repeat(2_048)), outcome: { kind: "disk", salt: "ab".repeat(2_048) } },
  {
    name: "a file of 4,097 bytes",
    build: (folder) => seed(folder, "a".repeat(4_097)),
    outcome: { kind: "own" },
    after: (folder) => expect(readFileSync(join(folder, "repo-salt"), "utf8")).toBe("a".repeat(4_097)),
  },
  {
    name: "a file of 4,097 bytes that others can read",
    build: (folder) => seed(folder, "a".repeat(4_097), 0o644),
    outcome: { kind: "own" },
    // Narrowed through the descriptor before its length is known.
    after: (folder) => expect(mode(join(folder, "repo-salt"))).toBe(0o600),
  },
  {
    name: "an empty file",
    build: (folder) => seed(folder, ""),
    outcome: { kind: "own" },
    after: (folder) => expect(statSync(join(folder, "repo-salt")).size).toBe(0),
  },
  {
    name: "a file of white space",
    build: (folder) => seed(folder, " \n\r\n\t"),
    outcome: { kind: "own" },
    after: (folder) => expect(readFileSync(join(folder, "repo-salt"), "utf8")).toBe(" \n\r\n\t"),
  },
  { name: "a salt others can read (0644)", build: (folder) => seed(folder, SEEDED, 0o644), outcome: { kind: "disk", salt: SEEDED }, after: (folder) => expect(mode(join(folder, "repo-salt"))).toBe(0o600) },
  { name: "a salt its group can read (0640)", build: (folder) => seed(folder, SEEDED, 0o640), outcome: { kind: "disk", salt: SEEDED }, after: (folder) => expect(mode(join(folder, "repo-salt"))).toBe(0o600) },
  { name: "a salt others can read (0604)", build: (folder) => seed(folder, SEEDED, 0o604), outcome: { kind: "disk", salt: SEEDED }, after: (folder) => expect(mode(join(folder, "repo-salt"))).toBe(0o600) },
  {
    name: "a link of ours to a salt",
    build: (folder) => {
      mkdirSync(folder);
      writeFileSync(join(folder, "elsewhere"), SEEDED, { mode: 0o600 });
      symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
    },
    outcome: { kind: "disk", salt: SEEDED },
    after: (folder) => {
      expect(lstatSync(join(folder, "repo-salt")).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(folder, "elsewhere"), "utf8")).toBe(SEEDED);
    },
  },
  {
    name: "a link of ours to a salt others can read",
    build: (folder) => {
      mkdirSync(folder);
      writeFileSync(join(folder, "elsewhere"), SEEDED);
      chmodSync(join(folder, "elsewhere"), 0o644);
      symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
    },
    outcome: { kind: "disk", salt: SEEDED },
    after: (folder) => {
      expect(lstatSync(join(folder, "repo-salt")).isSymbolicLink()).toBe(true);
      expect(mode(join(folder, "elsewhere"))).toBe(0o600);
    },
  },
  {
    name: "a link to nothing",
    build: (folder) => {
      mkdirSync(folder);
      symlinkSync(join(folder, "nowhere"), join(folder, "repo-salt"));
    },
    outcome: { kind: "own" },
    after: (folder) => {
      // Never written through: the name it points at is still free.
      expect(lstatSync(join(folder, "repo-salt")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(folder, "nowhere"))).toBe(false);
    },
  },
  {
    name: "a link loop",
    build: (folder) => {
      mkdirSync(folder);
      symlinkSync(join(folder, "back"), join(folder, "repo-salt"));
      symlinkSync(join(folder, "repo-salt"), join(folder, "back"));
    },
    outcome: { kind: "own" },
    after: (folder) => expect(lstatSync(join(folder, "repo-salt")).isSymbolicLink()).toBe(true),
  },
  {
    name: "a folder in the salt's place",
    build: (folder) => mkdirSync(join(folder, "repo-salt"), { recursive: true }),
    outcome: { kind: "own" },
    after: (folder) => expect(readdirSync(join(folder, "repo-salt"))).toEqual([]),
  },
  {
    name: "a link of ours to a folder",
    build: (folder) => {
      mkdirSync(join(folder, "elsewhere"), { recursive: true });
      symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
    },
    outcome: { kind: "own" },
    after: (folder) => expect(readdirSync(join(folder, "elsewhere"))).toEqual([]),
  },
  {
    name: "a salt this user cannot read",
    build: (folder) => seed(folder, SEEDED, 0o000),
    outcome: { kind: "own" },
    after: (folder) => expect(lstatSync(join(folder, "repo-salt")).mode & 0o777).toBe(0o000),
  },
  {
    name: "no salt file",
    build: (folder) => mkdirSync(folder),
    outcome: { kind: "created" },
  },
  {
    name: "no state folder",
    build: () => {},
    outcome: { kind: "created" },
    stateDir: (folder) => join(folder, "deeper", "state"),
  },
  {
    name: "a state folder that cannot be written",
    build: (folder) => {
      mkdirSync(folder);
      chmodSync(folder, 0o500);
    },
    outcome: { kind: "own" },
    after: (folder) => expect(readdirSync(folder)).toEqual([]),
  },
  {
    name: "a state folder that cannot be made",
    build: (folder) => {
      mkdirSync(folder);
      chmodSync(folder, 0o500);
    },
    outcome: { kind: "own" },
    stateDir: (folder) => join(folder, "state"),
    after: (folder) => expect(readdirSync(folder)).toEqual([]),
  },
  {
    name: "bytes that are not UTF-8",
    build: (folder) => seed(folder, Buffer.from([0xff, 0xfe, 0x61, 0x62])),
    outcome: { kind: "disk", salt: "\ufffd\ufffdab" },
  },
  {
    name: "a state folder no file system call accepts",
    build: () => {},
    outcome: { kind: "own" },
    stateDir: (folder) => `${folder}\u0000nul`,
  },
  // Last: a reader that waits on a FIFO is ended by the timeout, and only these two go unanswered.
  {
    name: "a FIFO in the salt's place",
    build: (folder) => {
      mkdirSync(folder);
      fifo(join(folder, "repo-salt"));
    },
    outcome: { kind: "own" },
    after: (folder) => expect(lstatSync(join(folder, "repo-salt")).isFIFO()).toBe(true),
  },
  {
    name: "a link of ours to a FIFO",
    build: (folder) => {
      mkdirSync(folder);
      fifo(join(folder, "elsewhere"));
      symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
    },
    outcome: { kind: "own" },
    after: (folder) => expect(lstatSync(join(folder, "elsewhere")).isFIFO()).toBe(true),
  },
];

/**
 * Every character JavaScript's trim() takes from either end of a string. The
 * collector and the TypeScript SDK trim the salt file with it, so the Python
 * SDK must take exactly these and no other.
 */
const TRIMMED = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029,
  0x202f, 0x205f, 0x3000, 0xfeff,
];
/** What Python's bare strip() takes and JavaScript's trim() does not: in a salt file these are part of the salt. */
const NOT_TRIMMED = [0x1c, 0x1d, 0x1e, 0x1f, 0x85];
const named = (code: number): string => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
const EVERY_TRIMMED = String.fromCharCode(...TRIMMED);
const loose = (name: string, fileMode: number): SaltCase => ({
  name,
  build: (folder) => seed(folder, SEEDED, fileMode),
  outcome: { kind: "disk", salt: SEEDED },
  after: (folder) => expect(mode(join(folder, "repo-salt"))).toBe(0o600),
});

// Before the two FIFO rows, which stay last.
CASES.splice(
  CASES.length - 2,
  0,
  { name: "a byte order mark before the salt", build: (folder) => seed(folder, `\ufeff${SEEDED}`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "a byte order mark after the salt", build: (folder) => seed(folder, `${SEEDED}\ufeff`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "a byte order mark and nothing else", build: (folder) => seed(folder, "\ufeff"), outcome: { kind: "own" } },
  { name: "a byte order mark, a newline, and nothing else", build: (folder) => seed(folder, "\ufeff\n"), outcome: { kind: "own" } },
  ...NOT_TRIMMED.flatMap((code): SaltCase[] => {
    const character = String.fromCharCode(code);
    return [
      { name: `${named(code)} before the salt, which is part of it`, build: (folder) => seed(folder, `${character}${SEEDED}`), outcome: { kind: "disk", salt: `${character}${SEEDED}` } },
      { name: `${named(code)} after the salt, which is part of it`, build: (folder) => seed(folder, `${SEEDED}${character}`), outcome: { kind: "disk", salt: `${SEEDED}${character}` } },
      { name: `${named(code)} and nothing else, which is the salt`, build: (folder) => seed(folder, character), outcome: { kind: "disk", salt: character } },
    ];
  }),
  { name: "U+00A0 around the salt", build: (folder) => seed(folder, `\u00a0${SEEDED}\u00a0`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "white space before the salt", build: (folder) => seed(folder, ` \t\r\n${SEEDED}`), outcome: { kind: "disk", salt: SEEDED } },
  { name: "every character JavaScript trims, around the salt", build: (folder) => seed(folder, `${EVERY_TRIMMED}${SEEDED}${EVERY_TRIMMED}`), outcome: { kind: "disk", salt: SEEDED } },
  {
    // The bound is on the bytes in the file, before anything is trimmed.
    name: "a salt of 4,096 bytes and a newline",
    build: (folder) => seed(folder, `${"ab".repeat(2_048)}\n`),
    outcome: { kind: "own" },
    after: (folder) => expect(readFileSync(join(folder, "repo-salt"), "utf8")).toBe(`${"ab".repeat(2_048)}\n`),
  },
  loose("a salt its group can write (0620)", 0o620),
  loose("a salt others can write (0602)", 0o602),
  loose("a salt nobody can write (0444)", 0o444),
  loose("a salt anyone can read and run (0755)", 0o755),
);

const READERS = ["the collector", "the TypeScript SDK", "the Python SDK"] as const;
type Reader = (typeof READERS)[number];

/** The reader's two answers for each case, in a process of its own: `[name, first, second]` per line. */
function runReader(reader: Reader, inputs: Array<[string, string]>, unused: string): Map<string, [string, string]> {
  const node = (module: string, call: string) => [
    process.execPath,
    "--experimental-strip-types",
    "--no-warnings=ExperimentalWarning",
    "--input-type=module",
    "-e",
    [
      `import { readFileSync, writeSync } from "node:fs";`,
      `const sdk = await import(${JSON.stringify(new URL(module, import.meta.url).href)});`,
      `const read = (dir) => ${call};`,
      `for (const [name, dir] of JSON.parse(readFileSync(0, "utf8"))) writeSync(1, JSON.stringify([name, read(dir), read(dir)]) + "\\n");`,
    ].join("\n"),
  ];
  const python = [
    "python3",
    "-B",
    "-c",
    [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(SDK_DIR)})`,
      "import seorak_ingest as sdk",
      "for name, folder in json.load(sys.stdin):",
      "    print(json.dumps([name, sdk.read_or_create_repo_salt(state_dir=folder), sdk.read_or_create_repo_salt(state_dir=folder)]), flush=True)",
    ].join("\n"),
  ];
  const [command, ...args] =
    reader === "the collector"
      ? node("../src/salt.ts", "sdk.readOrCreateSalt(dir)")
      : reader === "the TypeScript SDK"
        ? node("../sdk/seorak-ingest.ts", "sdk.readOrCreateRepoSalt({ stateDir: dir })")
        : python;
  const child = spawnSync(command!, args, {
    input: JSON.stringify(inputs),
    encoding: "utf8",
    timeout: 20_000,
    killSignal: "SIGKILL",
    // No reader is given the default folder; this is where one would land if it used it.
    env: { ...process.env, SEORAK_DIR: unused },
  });
  const answers = new Map<string, [string, string]>();
  for (const line of child.stdout.split("\n")) {
    if (line.length === 0) continue;
    const [name, first, second] = JSON.parse(line) as [string, string, string];
    answers.set(name, [first, second]);
  }
  return answers;
}

describe("one salt file, read by the collector and by both SDKs", () => {
  let root: string;
  const folderOf = (reader: Reader, index: number): string => join(root, String(READERS.indexOf(reader)), `case-${index}`);
  const answers = new Map<Reader, Map<string, [string, string]>>();

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "seorak-sdk-salt-table-"));
    for (const reader of READERS) {
      mkdirSync(join(root, String(READERS.indexOf(reader))));
      const inputs = CASES.map((entry, index): [string, string] => {
        const folder = folderOf(reader, index);
        entry.build(folder);
        return [entry.name, entry.stateDir?.(folder) ?? folder];
      });
      answers.set(reader, runReader(reader, inputs, join(root, "unused-default")));
    }
    // Three processes, each ended at 20 s if it waits on something: well past the default for a hook.
  }, 120_000);

  afterAll(() => {
    for (const reader of READERS) {
      CASES.forEach((_, index) => {
        const folder = folderOf(reader, index);
        // A folder made read-only for its case cannot be emptied until it is ours to write again.
        if (existsSync(folder)) chmodSync(folder, 0o700);
      });
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("never uses the default state folder", () => {
    expect(existsSync(join(root, "unused-default"))).toBe(false);
  });

  describe.each(CASES.map((entry, index) => ({ ...entry, index })))("$name", (entry) => {
    it.each(READERS)("%s", (reader) => {
      const folder = folderOf(reader, entry.index);
      const stateDir = entry.stateDir?.(folder) ?? folder;
      const answer = answers.get(reader)!.get(entry.name);
      expect(answer, `${reader} gave no answer`).toBeDefined();
      const [first, second] = answer!;
      // One salt per process, whatever the file gave.
      expect(second).toBe(first);
      if (entry.outcome.kind === "disk") {
        expect(first).toBe(entry.outcome.salt);
      } else if (entry.outcome.kind === "created") {
        expect(first).toMatch(HEX);
        expect(readFileSync(join(stateDir, "repo-salt"), "utf8")).toBe(first);
        expect(mode(join(stateDir, "repo-salt"))).toBe(0o600);
      } else {
        expect(first).toMatch(HEX);
        expect(first).not.toBe(SEEDED);
      }
      if (!stateDir.includes("\u0000") && existsSync(stateDir)) expect(temps(stateDir)).toEqual([]);
      entry.after?.(folder);
    });
  });

  it("gives each process a salt of its own where the file gives none", () => {
    const own = READERS.map((reader) => answers.get(reader)!.get("a folder in the salt's place")?.[0]);
    expect(new Set(own).size).toBe(READERS.length);
  });
});

// ---------------------------------------------------------------------------
// The TypeScript SDK, with node:fs staged
// ---------------------------------------------------------------------------

describe("the TypeScript SDK's salt reader", () => {
  let sandbox: string;
  const saltPath = () => join(sandbox, "repo-salt");
  const read = () => readOrCreateRepoSalt({ stateDir: sandbox });
  const opensOf = (path: string) => staged.opens.filter((entry) => entry.path === path);

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-sdk-salt-"));
    Object.assign(staged, { link: null, winner: "", foreignLink: null, foreignFile: null, lookedAt: null, afterLook: null, fchmodFails: false, readFails: false, shortWrites: false, tempExists: false, uidZero: false, inPlace: [], opens: [], calls: [], atLink: null });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    chmodSync(sandbox, 0o700);
    rmSync(sandbox, { recursive: true, force: true });
  });

  describe("creating the salt", () => {
    it("writes every byte to an owner-only temp file, syncs it, links it into place, then removes it", () => {
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(staged.atLink).toEqual({ text: salt, mode: 0o600 });
      expect(staged.calls).toHaveLength(2);
      const [sync, link] = staged.calls;
      expect(sync).toMatch(/^fsync \.repo-salt\.tmp-\d+-[0-9a-f]{16}$/);
      expect(link).toBe(`link ${sync!.slice("fsync ".length)}`);
      expect(readFileSync(saltPath(), "utf8")).toBe(salt);
      expect(mode(saltPath())).toBe(0o600);
      expect(temps(sandbox)).toEqual([]);
      expect(staged.opened.size).toBe(0);
    });

    it("goes on writing until every byte is in the temp file", () => {
      staged.shortWrites = true;
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(staged.atLink).toEqual({ text: salt, mode: 0o600 });
      expect(readFileSync(saltPath(), "utf8")).toBe(salt);
    });

    it("reads back the salt another process linked into place first, keeps it, and leaves no temp file", () => {
      staged.link = "race";
      staged.winner = OTHER;
      expect(read()).toBe(OTHER);
      // The name is taken, so nothing is created in place either.
      expect(staged.inPlace).toEqual([]);
      // The winner's salt is kept: a fault after the read-back changes nothing.
      staged.link = null;
      chmodSync(saltPath(), 0o000);
      expect(read()).toBe(OTHER);
      expect(temps(sandbox)).toEqual([]);
    });

    it("creates the salt in place when the temp file cannot be made", () => {
      staged.tempExists = true;
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(readFileSync(saltPath(), "utf8")).toBe(salt);
      expect(mode(saltPath())).toBe(0o600);
      expect(staged.inPlace).toEqual([saltPath()]);
      expect(staged.calls).toEqual([]);
    });

    it("creates the salt in place, exclusively, where hard links are not supported, never changing a mode by path", () => {
      staged.link = "unsupported";
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(readFileSync(saltPath(), "utf8")).toBe(salt);
      expect(mode(saltPath())).toBe(0o600);
      expect(staged.calls.filter((call) => call === "chmod" || call === "fchmod")).toEqual([]);
      expect(staged.inPlace).toEqual([saltPath()]);
      expect(read()).toBe(salt);
      expect(temps(sandbox)).toEqual([]);
    });

    it("reads back the winner's salt when the in-place create loses too", () => {
      staged.link = "unsupported_race";
      staged.winner = OTHER;
      expect(read()).toBe(OTHER);
      expect(readFileSync(saltPath(), "utf8")).toBe(OTHER);
      expect(temps(sandbox)).toEqual([]);
    });

    it("makes the state folder, and the folders it goes in, when they are missing", () => {
      const deep = join(sandbox, "a", "b");
      const salt = readOrCreateRepoSalt({ stateDir: deep });
      expect(readFileSync(join(deep, "repo-salt"), "utf8")).toBe(salt);
    });
  });

  describe("what it opens", () => {
    it("opens a regular file without following, blocking, or taking a terminal", () => {
      seed(sandbox, SEEDED);
      expect(read()).toBe(SEEDED);
      expect(opensOf(saltPath())).toEqual([{ path: saltPath(), flags: constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY | constants.O_NOFOLLOW }]);
      expect(staged.opened.size).toBe(0);
    });

    it("follows a link of ours, still without blocking or taking a terminal", () => {
      writeFileSync(join(sandbox, "elsewhere"), SEEDED, { mode: 0o600 });
      symlinkSync(join(sandbox, "elsewhere"), saltPath());
      expect(read()).toBe(SEEDED);
      expect(opensOf(saltPath())).toEqual([{ path: saltPath(), flags: constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY }]);
      expect(staged.opened.size).toBe(0);
    });

    it("never opens a folder, a FIFO, or a link of ours to a FIFO or a device", () => {
      for (const [name, build] of [
        ["folder", (folder: string) => mkdirSync(join(folder, "repo-salt"))],
        ["fifo", (folder: string) => fifo(join(folder, "repo-salt"))],
        ["link-to-fifo", (folder: string) => (fifo(join(folder, "elsewhere")), symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt")))],
        ["link-to-device", (folder: string) => symlinkSync("/dev/null", join(folder, "repo-salt"))],
      ] as const) {
        const folder = join(sandbox, name);
        mkdirSync(folder);
        build(folder);
        staged.opens = [];
        const own = readOrCreateRepoSalt({ stateDir: folder });
        expect(own).toMatch(HEX);
        expect(readOrCreateRepoSalt({ stateDir: folder })).toBe(own);
        expect(staged.opens.filter((entry) => entry.path === join(folder, "repo-salt")), name).toEqual([]);
        expect(temps(folder)).toEqual([]);
      }
    });

    it("refuses a link put in the file's place after it was looked at", () => {
      seed(sandbox, SEEDED);
      writeFileSync(join(sandbox, "elsewhere"), OTHER);
      chmodSync(join(sandbox, "elsewhere"), 0o644);
      staged.lookedAt = saltPath();
      staged.afterLook = () => {
        rmSync(saltPath());
        symlinkSync(join(sandbox, "elsewhere"), saltPath());
        // Another user's link from here on, so no later look follows it either.
        staged.foreignLink = saltPath();
      };
      const own = read();
      expect(staged.afterLook).toBeNull();
      expect(lstatSync(saltPath()).isSymbolicLink()).toBe(true);
      expect(own).toMatch(HEX);
      expect(own).not.toBe(SEEDED);
      expect(own).not.toBe(OTHER);
      expect(read()).toBe(own);
      // What the link names was never read or narrowed.
      expect(mode(join(sandbox, "elsewhere"))).toBe(0o644);
      expect(staged.calls).not.toContain("fchmod");
    });

    it("refuses a FIFO put in the file's place after it was looked at, even one with a salt waiting in it, as the collector does", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const held: number[] = [];
      const stage = (folder: string) => {
        seed(folder, SEEDED);
        staged.lookedAt = join(folder, "repo-salt");
        staged.afterLook = () => {
          rmSync(join(folder, "repo-salt"));
          fifo(join(folder, "repo-salt"));
          // Held open with a salt written into it: the open does not wait, and a read would be given these bytes.
          const writer = openSync(join(folder, "repo-salt"), constants.O_RDWR | constants.O_NONBLOCK);
          held.push(writer);
          writeSync(writer, OTHER);
        };
      };
      try {
        const collector = join(sandbox, "collector");
        for (const [folder, reader] of [
          [sandbox, () => read()],
          [collector, () => readOrCreateSalt(collector)],
        ] as const) {
          stage(folder);
          const own = reader();
          expect(staged.afterLook).toBeNull();
          expect(lstatSync(join(folder, "repo-salt")).isFIFO()).toBe(true);
          expect(own).toMatch(HEX);
          expect(own).not.toBe(SEEDED);
          expect(own).not.toBe(OTHER);
          expect(reader()).toBe(own);
        }
      } finally {
        for (const writer of held) closeSync(writer);
      }
    });

    it("gives no salt, and never throws, when the read fails, and closes what it opened", () => {
      seed(sandbox, SEEDED);
      staged.readFails = true;
      const own = read();
      expect(own).toMatch(HEX);
      expect(own).not.toBe(SEEDED);
      expect(staged.opened.size).toBe(0);
      staged.readFails = false;
      expect(read()).toBe(SEEDED);
    });
  });

  describe("a salt reached through a link", () => {
    const linkToSeeded = (fileMode = 0o600) => {
      writeFileSync(join(sandbox, "elsewhere"), SEEDED);
      chmodSync(join(sandbox, "elsewhere"), fileMode);
      symlinkSync(join(sandbox, "elsewhere"), saltPath());
    };

    it("is refused when another user owns the link, which is never opened, and the process keeps one salt of its own", () => {
      linkToSeeded(0o644);
      staged.foreignLink = saltPath();
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(salt).not.toBe(SEEDED);
      expect(read()).toBe(salt);
      expect(opensOf(saltPath())).toEqual([]);
      expect(mode(join(sandbox, "elsewhere"))).toBe(0o644);
      expect(temps(sandbox)).toEqual([]);
    });

    it("is refused when the file it opens is another user's, as fstat on the descriptor answers, and that file is not narrowed", () => {
      linkToSeeded(0o644);
      staged.foreignFile = saltPath();
      const salt = read();
      expect(salt).toMatch(HEX);
      expect(salt).not.toBe(SEEDED);
      expect(read()).toBe(salt);
      expect(mode(join(sandbox, "elsewhere"))).toBe(0o644);
      expect(staged.calls).not.toContain("fchmod");
      expect(staged.opened.size).toBe(0);
    });
  });

  describe("a regular file another user owns, with no link", () => {
    it("is read as the collector reads it, and its mode is left alone", () => {
      seed(sandbox, SEEDED, 0o644);
      staged.foreignFile = saltPath();
      expect(read()).toBe(SEEDED);
      expect(mode(saltPath())).toBe(0o644);
      expect(staged.calls).not.toContain("fchmod");
      const beside = join(sandbox, "collector");
      seed(beside, SEEDED, 0o644);
      staged.foreignFile = join(beside, "repo-salt");
      expect(readOrCreateSalt(beside)).toBe(SEEDED);
      expect(mode(join(beside, "repo-salt"))).toBe(0o644);
    });
  });

  describe("narrowing the salt file", () => {
    it("narrows it through the descriptor it read, never by path", () => {
      seed(sandbox, SEEDED, 0o644);
      staged.calls = [];
      expect(read()).toBe(SEEDED);
      expect(mode(saltPath())).toBe(0o600);
      expect(staged.calls).toEqual(["fchmod"]);
    });

    it("narrows a salt behind a link of ours through the descriptor it read, never by path", () => {
      writeFileSync(join(sandbox, "elsewhere"), SEEDED);
      chmodSync(join(sandbox, "elsewhere"), 0o644);
      symlinkSync(join(sandbox, "elsewhere"), saltPath());
      staged.calls = [];
      expect(read()).toBe(SEEDED);
      expect(mode(join(sandbox, "elsewhere"))).toBe(0o600);
      expect(staged.calls).toEqual(["fchmod"]);
    });

    it("leaves an owner-only salt alone", () => {
      seed(sandbox, SEEDED, 0o600);
      staged.calls = [];
      expect(read()).toBe(SEEDED);
      expect(staged.calls).toEqual([]);
    });

    it("reads the salt all the same when it cannot be narrowed", () => {
      seed(sandbox, SEEDED, 0o644);
      staged.fchmodFails = true;
      staged.calls = [];
      expect(read()).toBe(SEEDED);
      expect(staged.calls).toEqual(["fchmod"]);
      expect(mode(saltPath())).toBe(0o644);
      expect(staged.opened.size).toBe(0);
    });
  });

  describe("one salt per path for the life of the process", () => {
    it("keeps a salt it read through a later fault: unreadable, a folder in its place, gone", () => {
      seed(sandbox, SEEDED);
      expect(read()).toBe(SEEDED);
      chmodSync(saltPath(), 0o000);
      expect(read()).toBe(SEEDED);
      rmSync(saltPath());
      mkdirSync(saltPath());
      expect(read()).toBe(SEEDED);
      rmSync(saltPath(), { recursive: true });
      expect(read()).toBe(SEEDED);
      // Kept, so never created again either.
      expect(existsSync(saltPath())).toBe(false);
    });

    it("keeps a salt it created through a later fault", () => {
      const salt = read();
      rmSync(saltPath());
      writeFileSync(saltPath(), OTHER);
      expect(read()).toBe(salt);
    });

    it("uses one salt of its own while the file gives none, then the file's salt once it gives one, and keeps that", () => {
      mkdirSync(saltPath());
      const own = read();
      expect(own).toMatch(HEX);
      expect([read(), read()]).toEqual([own, own]);
      rmSync(saltPath(), { recursive: true });
      writeFileSync(saltPath(), `${SEEDED}\n`, { mode: 0o600 });
      expect(read()).toBe(SEEDED);
      chmodSync(saltPath(), 0o000);
      expect(read()).toBe(SEEDED);
    });

    it("never creates the file while a salt of its own stands in", () => {
      chmodSync(sandbox, 0o500);
      const own = read();
      expect(own).toMatch(HEX);
      chmodSync(sandbox, 0o700);
      expect(read()).toBe(own);
      expect(readdirSync(sandbox)).toEqual([]);
    });

    it("keeps each path's salt apart, and one path's salt whatever way the folder is spelled", () => {
      const first = join(sandbox, "first");
      const second = join(sandbox, "second");
      const a = readOrCreateRepoSalt({ stateDir: first });
      const b = readOrCreateRepoSalt({ stateDir: second });
      expect(a).not.toBe(b);
      rmSync(join(first, "repo-salt"));
      expect(readOrCreateRepoSalt({ stateDir: `${sandbox}/second/../first/` })).toBe(a);
      expect(existsSync(join(first, "repo-salt"))).toBe(false);
    });

    it("never keeps an explicit salt, and never touches the file for one", () => {
      expect(readOrCreateRepoSalt({ salt: `  ${OTHER}\n`, stateDir: sandbox })).toBe(OTHER);
      expect(readdirSync(sandbox)).toEqual([]);
      expect(staged.opens).toEqual([]);
      const disk = read();
      expect(disk).not.toBe(OTHER);
      expect(readOrCreateRepoSalt({ salt: OTHER, stateDir: sandbox })).toBe(OTHER);
      expect(read()).toBe(disk);
      expect(() => readOrCreateRepoSalt({ salt: " \n", stateDir: sandbox })).toThrow(SeorakIngestError);
    });
  });

  describe("what is trimmed from a salt", () => {
    it("is what JavaScript's trim() takes, which is the list this file names", () => {
      const trimmed: number[] = [];
      for (let code = 0; code <= 0xffff; code += 1) if (String.fromCharCode(code).trim() === "") trimmed.push(code);
      expect(trimmed).toEqual(TRIMMED);
    });

    it("takes exactly that from an explicit salt, over every code point up to U+FFFF", () => {
      const trimmed: number[] = [];
      for (let code = 0; code <= 0xffff; code += 1) {
        const character = String.fromCharCode(code);
        if (readOrCreateRepoSalt({ salt: `${character}x${character}` }) === "x") trimmed.push(code);
      }
      expect(trimmed).toEqual(TRIMMED);
    });
  });

  describe("what it says", () => {
    it("writes no line anywhere: narrowing, falling back, or switching to the file's salt", () => {
      const spies = [
        vi.spyOn(console, "error").mockImplementation(() => {}),
        vi.spyOn(console, "warn").mockImplementation(() => {}),
        vi.spyOn(console, "log").mockImplementation(() => {}),
        vi.spyOn(console, "info").mockImplementation(() => {}),
        vi.spyOn(process.stderr, "write").mockImplementation(() => true),
        vi.spyOn(process.stdout, "write").mockImplementation(() => true),
      ];
      const loose = join(sandbox, "loose");
      seed(loose, SEEDED, 0o644);
      expect(readOrCreateRepoSalt({ stateDir: loose })).toBe(SEEDED);
      const bad = join(sandbox, "bad");
      mkdirSync(join(bad, "repo-salt"), { recursive: true });
      const own = readOrCreateRepoSalt({ stateDir: bad });
      rmSync(join(bad, "repo-salt"), { recursive: true });
      writeFileSync(join(bad, "repo-salt"), OTHER);
      expect(readOrCreateRepoSalt({ stateDir: bad })).toBe(OTHER);
      expect(own).not.toBe(OTHER);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("a platform with no user ids", () => {
    it("follows no link and narrows nothing, as the collector does there", () => {
      const real = process.getuid;
      const link = join(sandbox, "link");
      const loose = join(sandbox, "loose");
      const collectorLink = join(sandbox, "collector-link");
      const collectorLoose = join(sandbox, "collector-loose");
      for (const folder of [link, collectorLink]) {
        mkdirSync(folder);
        writeFileSync(join(folder, "elsewhere"), SEEDED, { mode: 0o600 });
        symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
      }
      for (const folder of [loose, collectorLoose]) seed(folder, SEEDED, 0o644);
      vi.spyOn(console, "error").mockImplementation(() => {});
      (process as { getuid?: unknown }).getuid = undefined;
      try {
        const own = readOrCreateRepoSalt({ stateDir: link });
        expect(own).toMatch(HEX);
        expect(own).not.toBe(SEEDED);
        expect(readOrCreateSalt(collectorLink)).not.toBe(SEEDED);
        expect(readOrCreateRepoSalt({ stateDir: loose })).toBe(SEEDED);
        expect(readOrCreateSalt(collectorLoose)).toBe(SEEDED);
      } finally {
        (process as { getuid?: unknown }).getuid = real;
      }
      expect(mode(join(loose, "repo-salt"))).toBe(0o644);
      expect(mode(join(collectorLoose, "repo-salt"))).toBe(0o644);
    });

    it("is never taken for user 0, the owner such a platform gives every file", () => {
      const real = process.getuid;
      const link = join(sandbox, "link");
      const loose = join(sandbox, "loose");
      const collectorLink = join(sandbox, "collector-link");
      const collectorLoose = join(sandbox, "collector-loose");
      for (const folder of [link, collectorLink]) {
        mkdirSync(folder);
        writeFileSync(join(folder, "elsewhere"), SEEDED, { mode: 0o600 });
        symlinkSync(join(folder, "elsewhere"), join(folder, "repo-salt"));
      }
      for (const folder of [loose, collectorLoose]) seed(folder, SEEDED, 0o644);
      vi.spyOn(console, "error").mockImplementation(() => {});
      staged.uidZero = true;
      (process as { getuid?: unknown }).getuid = undefined;
      try {
        const own = readOrCreateRepoSalt({ stateDir: link });
        expect(own).toMatch(HEX);
        expect(own).not.toBe(SEEDED);
        expect(readOrCreateSalt(collectorLink)).not.toBe(SEEDED);
        expect(readOrCreateRepoSalt({ stateDir: loose })).toBe(SEEDED);
        expect(readOrCreateSalt(collectorLoose)).toBe(SEEDED);
      } finally {
        (process as { getuid?: unknown }).getuid = real;
        staged.uidZero = false;
      }
      expect(staged.calls).not.toContain("fchmod");
      expect(mode(join(loose, "repo-salt"))).toBe(0o644);
      expect(mode(join(collectorLoose, "repo-salt"))).toBe(0o644);
    });
  });
});

// ---------------------------------------------------------------------------
// The Python SDK, with `os` staged inside the spawned script
// ---------------------------------------------------------------------------

const PYTHON_STAGING = String.raw`
import errno, json, os, stat, sys
sys.path.insert(0, os.environ["SALT_SDK_DIR"])
import seorak_ingest as sdk

sandbox = os.environ["SALT_SANDBOX"]
salt_path = os.path.join(sandbox, "repo-salt")
elsewhere = os.path.join(sandbox, "elsewhere")
SEEDED = "deadbeef" * 8
OTHER = "feedface" * 8
real = {name: getattr(os, name) for name in ("open", "close", "link", "fsync", "chmod", "fchmod", "lstat", "fstat", "getuid", "read", "write")}
staged = {"link": None, "winner": "", "foreign_link": None, "foreign_file": None, "after_look": None, "fchmod_fails": False, "read_fails": False, "short_writes": False, "temp_exists": False, "uid_zero": False, "at_link": None}
calls, opens, tries, opened = [], [], [], {}

def foreign(result):
    fields = list(result)
    fields[4] += 1  # st_uid
    return os.stat_result(fields)

def owned_by_zero(result):
    # What a platform with no user ids answers for every file.
    fields = list(result)
    fields[4] = 0
    return os.stat_result(fields)

def open_(path, flags, mode=0o777, **kwargs):
    if staged["temp_exists"] and os.path.basename(os.fspath(path)).startswith(".repo-salt.tmp-"):
        raise FileExistsError(errno.EEXIST, "file exists")
    tries.append([os.fspath(path), flags])
    descriptor = real["open"](path, flags, mode, **kwargs)
    opened[descriptor] = os.fspath(path)
    opens.append([os.fspath(path), flags])
    return descriptor

def close_(descriptor):
    real["close"](descriptor)
    opened.pop(descriptor, None)

def fsync_(descriptor):
    calls.append("fsync " + os.path.basename(opened.get(descriptor, "?")))
    real["fsync"](descriptor)

def link_(source, target, **kwargs):
    calls.append("link " + os.path.basename(source))
    staged["at_link"] = {"text": text(source), "mode": mode(source)}
    if staged["link"] in ("race", "unsupported_race"):
        descriptor = real["open"](target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        real["write"](descriptor, staged["winner"].encode())
        real["close"](descriptor)
    if staged["link"] in ("unsupported", "unsupported_race"):
        raise OSError(errno.ENOTSUP, "operation not supported")
    real["link"](source, target, **kwargs)

def chmod_(*args, **kwargs):
    calls.append("chmod")
    real["chmod"](*args, **kwargs)

def fchmod_(*args, **kwargs):
    calls.append("fchmod")
    if staged["fchmod_fails"]:
        raise PermissionError(errno.EPERM, "operation not permitted")
    real["fchmod"](*args, **kwargs)

def lstat_(path, **kwargs):
    result = real["lstat"](path, **kwargs)
    if os.fspath(path) == salt_path and staged["after_look"] is not None:
        swap, staged["after_look"] = staged["after_look"], None
        swap()
    if staged["uid_zero"]:
        return owned_by_zero(result)
    return foreign(result) if os.fspath(path) == staged["foreign_link"] else result

def fstat_(descriptor):
    result = real["fstat"](descriptor)
    if staged["uid_zero"]:
        return owned_by_zero(result)
    return foreign(result) if opened.get(descriptor) == staged["foreign_file"] else result

def read_(descriptor, count):
    if staged["read_fails"]:
        raise OSError(errno.EIO, "i/o error")
    return real["read"](descriptor, count)

def write_(descriptor, data):
    # Each write takes at most ten bytes when staged, so only a writer that goes on writes it all.
    return real["write"](descriptor, data[:10] if staged["short_writes"] else data)

os.open, os.close, os.link, os.fsync, os.chmod, os.fchmod, os.lstat, os.fstat = open_, close_, link_, fsync_, chmod_, fchmod_, lstat_, fstat_
os.read, os.write = read_, write_

def read(folder=sandbox):
    return sdk.read_or_create_repo_salt(state_dir=folder)

def mode(path):
    return stat.S_IMODE(os.stat(path).st_mode)

def text(path):
    with open(path, encoding="utf-8") as handle:
        return handle.read()

def seed(path, value, file_mode=0o600):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(value)
    real["chmod"](path, file_mode)

def temps(folder=sandbox):
    return sorted(name for name in os.listdir(folder) if name.startswith(".repo-salt.tmp-"))

def opens_of(path):
    return [entry for entry in opens if entry[0] == path]

def creates_of(path):
    # Every open of the path that would create it, whether or not it could: the in-place create of the salt.
    return [entry for entry in tries if entry[0] == path and entry[1] & os.O_CREAT]

def done(**result):
    print(json.dumps(result))
`;

describe("the Python SDK's salt reader", () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "seorak-sdk-salt-py-"));
  });
  afterEach(() => {
    chmodSync(sandbox, 0o700);
    rmSync(sandbox, { recursive: true, force: true });
  });

  /** Run `body` after the staging above. It prints one JSON line, and nothing else on either stream. */
  function python<T>(body: string, extra: Record<string, string> = {}): T {
    const child = spawnSync("python3", ["-B", "-c", `${PYTHON_STAGING}\n${body}`], {
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
      env: { ...process.env, ...extra, SEORAK_DIR: join(sandbox, "unused-default"), SALT_SANDBOX: sandbox, SALT_SDK_DIR: SDK_DIR },
    });
    expect(child.stderr).toBe("");
    expect(child.status).toBe(0);
    const lines = child.stdout.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    expect(existsSync(join(sandbox, "unused-default"))).toBe(false);
    return JSON.parse(lines[0]!) as T;
  }

  describe("creating the salt", () => {
    it("writes every byte to an owner-only temp file, syncs it, links it into place, then removes it", () => {
      const result = python<{ salt: string; atLink: unknown; calls: string[]; text: string; mode: number; temps: string[]; open: number }>(String.raw`
salt = read()
done(salt=salt, atLink=staged["at_link"], calls=calls, text=text(salt_path), mode=mode(salt_path), temps=temps(), open=len(opened))
`);
      expect(result.salt).toMatch(HEX);
      expect(result.atLink).toEqual({ text: result.salt, mode: 0o600 });
      expect(result.calls).toHaveLength(2);
      expect(result.calls[0]).toMatch(/^fsync \.repo-salt\.tmp-\d+-[0-9a-f]{16}$/);
      expect(result.calls[1]).toBe(`link ${result.calls[0]!.slice("fsync ".length)}`);
      expect(result.text).toBe(result.salt);
      expect(result.mode).toBe(0o600);
      expect(result.temps).toEqual([]);
      expect(result.open).toBe(0);
    });

    it("goes on writing until every byte is in the file, through the temp file or in place", () => {
      const result = python<{ linked: string; atLink: unknown; linkedText: string; inPlace: string; inPlaceText: string }>(String.raw`
staged["short_writes"] = True
linked = read()
at_link = staged["at_link"]
staged["link"] = "unsupported"
beside = os.path.join(sandbox, "beside")
in_place = read(beside)
done(linked=linked, atLink=at_link, linkedText=text(salt_path), inPlace=in_place, inPlaceText=text(os.path.join(beside, "repo-salt")))
`);
      expect(result.linked).toMatch(HEX);
      expect(result.inPlace).toMatch(HEX);
      expect(result).toEqual({ linked: result.linked, atLink: { text: result.linked, mode: 0o600 }, linkedText: result.linked, inPlace: result.inPlace, inPlaceText: result.inPlace });
    });

    it("reads back the salt another process linked into place first, keeps it, and leaves no temp file", () => {
      const result = python<{ first: string; inPlace: unknown[]; second: string; temps: string[] }>(String.raw`
staged["link"], staged["winner"] = "race", OTHER
first = read()
in_place = creates_of(salt_path)
staged["link"] = None
real["chmod"](salt_path, 0o000)
done(first=first, inPlace=in_place, second=read(), temps=temps())
`);
      // The name is taken, so nothing is created in place either.
      expect(result).toEqual({ first: OTHER, inPlace: [], second: OTHER, temps: [] });
    });

    it("creates the salt in place when the temp file cannot be made", () => {
      const result = python<{ salt: string; text: string; mode: number; inPlace: number; calls: string[] }>(String.raw`
staged["temp_exists"] = True
salt = read()
done(salt=salt, text=text(salt_path), mode=mode(salt_path), inPlace=len(creates_of(salt_path)), calls=calls)
`);
      expect(result.salt).toMatch(HEX);
      expect(result).toEqual({ salt: result.salt, text: result.salt, mode: 0o600, inPlace: 1, calls: [] });
    });

    it("creates the salt in place, exclusively, where hard links are not supported, never changing a mode by path", () => {
      const result = python<{ salt: string; text: string; mode: number; modeCalls: string[]; inPlace: number; again: string; temps: string[] }>(String.raw`
staged["link"] = "unsupported"
salt = read()
done(salt=salt, text=text(salt_path), mode=mode(salt_path), modeCalls=[call for call in calls if call in ("chmod", "fchmod")], inPlace=len(creates_of(salt_path)), again=read(), temps=temps())
`);
      expect(result.salt).toMatch(HEX);
      expect(result).toEqual({ salt: result.salt, text: result.salt, mode: 0o600, modeCalls: [], inPlace: 1, again: result.salt, temps: [] });
    });

    it("reads back the winner's salt when the in-place create loses too", () => {
      const result = python<{ salt: string; text: string; temps: string[] }>(String.raw`
staged["link"], staged["winner"] = "unsupported_race", OTHER
done(salt=read(), text=text(salt_path), temps=temps())
`);
      expect(result).toEqual({ salt: OTHER, text: OTHER, temps: [] });
    });

    it("makes the state folder, and the folders it goes in, when they are missing", () => {
      const result = python<{ salt: string; text: string }>(String.raw`
deep = os.path.join(sandbox, "a", "b")
salt = read(deep)
done(salt=salt, text=text(os.path.join(deep, "repo-salt")))
`);
      expect(result.salt).toMatch(HEX);
      expect(result.text).toBe(result.salt);
    });
  });

  describe("what it opens", () => {
    it("opens a regular file without following, blocking, or taking a terminal", () => {
      const result = python<{ salt: string; opens: unknown; expected: unknown; open: number }>(String.raw`
seed(salt_path, SEEDED)
salt = read()
done(salt=salt, opens=opens_of(salt_path), expected=[[salt_path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_NOFOLLOW]], open=len(opened))
`);
      expect(result.salt).toBe(SEEDED);
      expect(result.opens).toEqual(result.expected);
      expect(result.open).toBe(0);
    });

    it("follows a link of ours, still without blocking or taking a terminal", () => {
      const result = python<{ salt: string; opens: unknown; expected: unknown; open: number }>(String.raw`
seed(elsewhere, SEEDED)
os.symlink(elsewhere, salt_path)
salt = read()
done(salt=salt, opens=opens_of(salt_path), expected=[[salt_path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOCTTY]], open=len(opened))
`);
      expect(result.salt).toBe(SEEDED);
      expect(result.opens).toEqual(result.expected);
      expect(result.open).toBe(0);
    });

    it("never opens a folder, a FIFO, or a link of ours to a FIFO or a device", () => {
      const result = python<Record<string, { own: string; again: string; opens: unknown[]; temps: string[] }>>(String.raw`
out = {}
for name in ("folder", "fifo", "link-to-fifo", "link-to-device"):
    folder = os.path.join(sandbox, name)
    target = os.path.join(folder, "repo-salt")
    os.mkdir(folder)
    if name == "folder":
        os.mkdir(target)
    elif name == "fifo":
        os.mkfifo(target)
    elif name == "link-to-fifo":
        os.mkfifo(os.path.join(folder, "elsewhere"))
        os.symlink(os.path.join(folder, "elsewhere"), target)
    else:
        os.symlink("/dev/null", target)
    own = read(folder)
    out[name] = {"own": own, "again": read(folder), "opens": opens_of(target), "temps": temps(folder)}
done(**out)
`);
      expect(Object.keys(result)).toEqual(["folder", "fifo", "link-to-fifo", "link-to-device"]);
      for (const [name, entry] of Object.entries(result)) {
        expect(entry.own, name).toMatch(HEX);
        expect(entry, name).toEqual({ own: entry.own, again: entry.own, opens: [], temps: [] });
      }
    });

    it("refuses a link put in the file's place after it was looked at", () => {
      const result = python<{ own: string; again: string; mode: number; calls: string[]; swapped: boolean }>(String.raw`
seed(salt_path, SEEDED)
seed(elsewhere, OTHER, 0o644)
def swap():
    os.unlink(salt_path)
    os.symlink(elsewhere, salt_path)
    staged["foreign_link"] = salt_path
staged["after_look"] = swap
own = read()
done(own=own, again=read(), mode=mode(elsewhere), calls=calls, swapped=staged["after_look"] is None and os.path.islink(salt_path))
`);
      expect(result.swapped).toBe(true);
      expect(result.own).toMatch(HEX);
      expect(result.own).not.toBe(SEEDED);
      expect(result.own).not.toBe(OTHER);
      expect(result.again).toBe(result.own);
      expect(result.mode).toBe(0o644);
      expect(result.calls).not.toContain("fchmod");
    });

    it("refuses a FIFO put in the file's place after it was looked at, even one with a salt waiting in it", () => {
      const result = python<{ own: string; again: string; swapped: boolean }>(String.raw`
seed(salt_path, SEEDED)
held = []
def swap():
    os.unlink(salt_path)
    os.mkfifo(salt_path)
    held.append(real["open"](salt_path, os.O_RDWR | os.O_NONBLOCK))
    real["write"](held[0], OTHER.encode())
staged["after_look"] = swap
own = read()
done(own=own, again=read(), swapped=staged["after_look"] is None and stat.S_ISFIFO(real["lstat"](salt_path).st_mode))
`);
      expect(result.swapped).toBe(true);
      expect(result.own).toMatch(HEX);
      expect(result.own).not.toBe(SEEDED);
      expect(result.own).not.toBe(OTHER);
      expect(result.again).toBe(result.own);
    });

    it("gives no salt, and never raises, when the read fails, and closes what it opened", () => {
      const result = python<{ own: string; open: number; after: string }>(String.raw`
seed(salt_path, SEEDED)
staged["read_fails"] = True
own = read()
still_open = len(opened)
staged["read_fails"] = False
done(own=own, open=still_open, after=read())
`);
      expect(result.own).toMatch(HEX);
      expect(result.own).not.toBe(SEEDED);
      expect(result).toEqual({ own: result.own, open: 0, after: SEEDED });
    });
  });

  describe("a salt reached through a link", () => {
    it("is refused when another user owns the link, which is never opened, and the process keeps one salt of its own", () => {
      const result = python<{ salt: string; again: string; opens: unknown[]; mode: number; temps: string[] }>(String.raw`
seed(elsewhere, SEEDED, 0o644)
os.symlink(elsewhere, salt_path)
staged["foreign_link"] = salt_path
salt = read()
done(salt=salt, again=read(), opens=opens_of(salt_path), mode=mode(elsewhere), temps=temps())
`);
      expect(result.salt).toMatch(HEX);
      expect(result.salt).not.toBe(SEEDED);
      expect(result).toEqual({ salt: result.salt, again: result.salt, opens: [], mode: 0o644, temps: [] });
    });

    it("is refused when the file it opens is another user's, as fstat on the descriptor answers, and that file is not narrowed", () => {
      const result = python<{ salt: string; again: string; mode: number; calls: string[]; open: number }>(String.raw`
seed(elsewhere, SEEDED, 0o644)
os.symlink(elsewhere, salt_path)
staged["foreign_file"] = salt_path
salt = read()
done(salt=salt, again=read(), mode=mode(elsewhere), calls=[call for call in calls if call == "fchmod"], open=len(opened))
`);
      expect(result.salt).toMatch(HEX);
      expect(result.salt).not.toBe(SEEDED);
      expect(result).toEqual({ salt: result.salt, again: result.salt, mode: 0o644, calls: [], open: 0 });
    });
  });

  describe("a regular file another user owns, with no link", () => {
    it("is read as the collector reads it, and its mode is left alone", () => {
      const result = python<{ salt: string; mode: number; calls: string[] }>(String.raw`
seed(salt_path, SEEDED, 0o644)
staged["foreign_file"] = salt_path
done(salt=read(), mode=mode(salt_path), calls=calls)
`);
      expect(result).toEqual({ salt: SEEDED, mode: 0o644, calls: [] });
    });
  });

  describe("narrowing the salt file", () => {
    it("narrows it through the descriptor it read, never by path", () => {
      const result = python<{ salt: string; mode: number; calls: string[] }>(String.raw`
seed(salt_path, SEEDED, 0o644)
done(salt=read(), mode=mode(salt_path), calls=calls)
`);
      expect(result).toEqual({ salt: SEEDED, mode: 0o600, calls: ["fchmod"] });
    });

    it("narrows a salt behind a link of ours through the descriptor it read, never by path", () => {
      const result = python<{ salt: string; mode: number; calls: string[] }>(String.raw`
seed(elsewhere, SEEDED, 0o644)
os.symlink(elsewhere, salt_path)
done(salt=read(), mode=mode(elsewhere), calls=calls)
`);
      expect(result).toEqual({ salt: SEEDED, mode: 0o600, calls: ["fchmod"] });
    });

    it("leaves an owner-only salt alone", () => {
      const result = python<{ salt: string; calls: string[] }>(String.raw`
seed(salt_path, SEEDED, 0o600)
done(salt=read(), calls=calls)
`);
      expect(result).toEqual({ salt: SEEDED, calls: [] });
    });

    it("reads the salt all the same when it cannot be narrowed", () => {
      const result = python<{ salt: string; mode: number; calls: string[]; open: number }>(String.raw`
seed(salt_path, SEEDED, 0o644)
staged["fchmod_fails"] = True
done(salt=read(), mode=mode(salt_path), calls=calls, open=len(opened))
`);
      expect(result).toEqual({ salt: SEEDED, mode: 0o644, calls: ["fchmod"], open: 0 });
    });
  });

  describe("one salt per path for the life of the process", () => {
    it("keeps a salt it read through a later fault: unreadable, a folder in its place, gone", () => {
      const result = python<{ salts: string[]; exists: boolean }>(String.raw`
seed(salt_path, SEEDED)
salts = [read()]
real["chmod"](salt_path, 0o000)
salts.append(read())
os.unlink(salt_path)
os.mkdir(salt_path)
salts.append(read())
os.rmdir(salt_path)
salts.append(read())
done(salts=salts, exists=os.path.lexists(salt_path))
`);
      expect(result).toEqual({ salts: [SEEDED, SEEDED, SEEDED, SEEDED], exists: false });
    });

    it("keeps a salt it created through a later fault", () => {
      const result = python<{ first: string; second: string }>(String.raw`
first = read()
os.unlink(salt_path)
seed(salt_path, OTHER)
done(first=first, second=read())
`);
      expect(result.first).toMatch(HEX);
      expect(result.second).toBe(result.first);
    });

    it("uses one salt of its own while the file gives none, then the file's salt once it gives one, and keeps that", () => {
      const result = python<{ own: string[]; disk: string[] }>(String.raw`
os.mkdir(salt_path)
own = [read(), read(), read()]
os.rmdir(salt_path)
seed(salt_path, SEEDED + "\n")
disk = [read()]
real["chmod"](salt_path, 0o000)
disk.append(read())
done(own=own, disk=disk)
`);
      expect(result.own[0]).toMatch(HEX);
      expect(result).toEqual({ own: [result.own[0], result.own[0], result.own[0]], disk: [SEEDED, SEEDED] });
    });

    it("never creates the file while a salt of its own stands in", () => {
      const result = python<{ own: string; again: string; names: string[] }>(String.raw`
real["chmod"](sandbox, 0o500)
own = read()
real["chmod"](sandbox, 0o700)
done(own=own, again=read(), names=os.listdir(sandbox))
`);
      expect(result.own).toMatch(HEX);
      expect(result).toEqual({ own: result.own, again: result.own, names: [] });
    });

    it("keeps each path's salt apart, and one path's salt whatever way the folder is spelled", () => {
      const result = python<{ a: string; b: string; respelled: string; exists: boolean }>(String.raw`
first, second = os.path.join(sandbox, "first"), os.path.join(sandbox, "second")
a, b = read(first), read(second)
os.unlink(os.path.join(first, "repo-salt"))
done(a=a, b=b, respelled=read(os.path.join(sandbox, "second", "..", "first") + "/"), exists=os.path.exists(os.path.join(first, "repo-salt")))
`);
      expect(result.a).not.toBe(result.b);
      expect(result).toEqual({ a: result.a, b: result.b, respelled: result.a, exists: false });
    });

    it("gives two threads that fall back together one salt, not one each", () => {
      const result = python<{ salts: string[]; later: string }>(String.raw`
import threading
os.mkdir(salt_path)
together = threading.Barrier(2, timeout=10)
urandom = os.urandom
def urandom_(count):
    # The only draw left once creating is out of the way: both threads are past every look at what is kept.
    together.wait()
    return urandom(count)
sdk._create_salt_file = lambda path: None
os.urandom = urandom_
salts = [None, None]
def fall_back(index):
    salts[index] = read()
threads = [threading.Thread(target=fall_back, args=(index,)) for index in range(2)]
for thread in threads:
    thread.start()
for thread in threads:
    thread.join()
os.urandom = urandom
done(salts=salts, later=read())
`);
      expect(result.salts[0]).toMatch(HEX);
      expect(result).toEqual({ salts: [result.salts[0], result.salts[0]], later: result.salts[0] });
    });

    it("never keeps an explicit salt, and never touches the file for one", () => {
      const result = python<{ explicit: string; names: string[]; opens: number; disk: string; again: string; after: string; refused: boolean }>(String.raw`
explicit = sdk.read_or_create_repo_salt(salt="  " + OTHER + "\n", state_dir=sandbox)
names, count = os.listdir(sandbox), len(opens)
disk = read()
again = sdk.read_or_create_repo_salt(salt=OTHER, state_dir=sandbox)
refused = False
try:
    sdk.read_or_create_repo_salt(salt=" \n", state_dir=sandbox)
except sdk.SeorakIngestError:
    refused = True
done(explicit=explicit, names=names, opens=count, disk=disk, again=again, after=read(), refused=refused)
`);
      expect(result.disk).toMatch(HEX);
      expect(result.disk).not.toBe(OTHER);
      expect(result).toEqual({ explicit: OTHER, names: [], opens: 0, disk: result.disk, again: OTHER, after: result.disk, refused: true });
    });
  });

  describe("what is trimmed from a salt", () => {
    it("is exactly what JavaScript's trim() takes, from the file and from an explicit salt, over every code point up to U+FFFF", () => {
      const result = python<{ explicit: number[]; fromFile: number[] }>(String.raw`
explicit = [code for code in range(0x10000) if sdk.read_or_create_repo_salt(salt=chr(code) + "x" + chr(code)) == "x"]
seed(salt_path, "x")
content = [b""]
os.read = lambda descriptor, count: content[0]
from_file = []
for code in range(0x10000):
    if 0xD800 <= code <= 0xDFFF:
        continue  # Half of a pair: no file holds one as UTF-8.
    content[0] = (chr(code) + "x" + chr(code)).encode("utf-8")
    if sdk._read_salt_file(salt_path) == "x":
        from_file.append(code)
done(explicit=explicit, fromFile=from_file)
`);
      expect(result.explicit).toEqual(TRIMMED);
      expect(result.fromFile).toEqual(TRIMMED);
    });

    it("keeps in an explicit salt what the TypeScript SDK keeps", () => {
      const salt = `\ufeff \u001c${OTHER}\u0085\u00a0\n`;
      const result = python<{ salt: string }>(String.raw`
done(salt=sdk.read_or_create_repo_salt(salt=json.loads(os.environ["SALT_GIVEN"])))
`, { SALT_GIVEN: JSON.stringify(salt) });
      expect(result.salt).toBe(`\u001c${OTHER}\u0085`);
      expect(readOrCreateRepoSalt({ salt })).toBe(result.salt);
    });
  });

  describe("a platform without a call the reader uses", () => {
    it("creates the salt in place, exclusively, where there is no hard link call, and never raises", () => {
      const result = python<{ salt: string; text: string; mode: number; temps: string[]; tempTries: unknown[]; inPlace: number; calls: string[]; fifo: string[]; dangling: string[] }>(String.raw`
del os.link
salt = read()
fifo, dangling = os.path.join(sandbox, "fifo"), os.path.join(sandbox, "dangling")
os.mkdir(fifo)
os.mkfifo(os.path.join(fifo, "repo-salt"))
os.mkdir(dangling)
os.symlink(os.path.join(dangling, "nowhere"), os.path.join(dangling, "repo-salt"))
done(salt=salt, text=text(salt_path), mode=mode(salt_path), temps=temps(), tempTries=[entry for entry in tries if ".repo-salt.tmp-" in entry[0]],
     inPlace=len(creates_of(salt_path)), calls=calls, fifo=[read(fifo), read(fifo)], dangling=[read(dangling), read(dangling)])
`);
      expect(result.salt).toMatch(HEX);
      expect(result.fifo[0]).toMatch(HEX);
      expect(result.dangling[0]).toMatch(HEX);
      expect(result).toEqual({
        salt: result.salt,
        text: result.salt,
        mode: 0o600,
        temps: [],
        tempTries: [],
        inPlace: 1,
        calls: [],
        fifo: [result.fifo[0], result.fifo[0]],
        dangling: [result.dangling[0], result.dangling[0]],
      });
    });

    it("reads a salt others can read, and leaves its mode, where there is no fchmod call", () => {
      const result = python<{ plain: string; plainMode: number; linked: string; linkedMode: number }>(String.raw`
del os.fchmod
linked = os.path.join(sandbox, "linked")
seed(salt_path, SEEDED, 0o644)
seed(os.path.join(linked, "elsewhere"), OTHER, 0o644)
os.symlink(os.path.join(linked, "elsewhere"), os.path.join(linked, "repo-salt"))
done(plain=read(), plainMode=mode(salt_path), linked=read(linked), linkedMode=mode(os.path.join(linked, "elsewhere")))
`);
      expect(result).toEqual({ plain: SEEDED, plainMode: 0o644, linked: OTHER, linkedMode: 0o644 });
    });

    it("is never taken for user 0, the owner a platform with no user ids gives every file", () => {
      const result = python<{ own: string; loose: string; mode: number; calls: string[] }>(String.raw`
link, loose = os.path.join(sandbox, "link"), os.path.join(sandbox, "loose")
seed(os.path.join(link, "elsewhere"), SEEDED)
os.symlink(os.path.join(link, "elsewhere"), os.path.join(link, "repo-salt"))
seed(os.path.join(loose, "repo-salt"), SEEDED, 0o644)
staged["uid_zero"] = True
del os.getuid
try:
    own, read_loose = read(link), read(loose)
finally:
    os.getuid = real["getuid"]
    staged["uid_zero"] = False
done(own=own, loose=read_loose, mode=mode(os.path.join(loose, "repo-salt")), calls=[call for call in calls if call in ("chmod", "fchmod")])
`);
      expect(result.own).toMatch(HEX);
      expect(result.own).not.toBe(SEEDED);
      expect(result).toEqual({ own: result.own, loose: SEEDED, mode: 0o644, calls: [] });
    });
  });

  describe("a platform with no user ids, or without these open flags", () => {
    it("follows no link and narrows nothing where there is no getuid", () => {
      const result = python<{ own: string; loose: string; mode: number; calls: string[] }>(String.raw`
link, loose = os.path.join(sandbox, "link"), os.path.join(sandbox, "loose")
seed(os.path.join(link, "elsewhere"), SEEDED)
os.symlink(os.path.join(link, "elsewhere"), os.path.join(link, "repo-salt"))
seed(os.path.join(loose, "repo-salt"), SEEDED, 0o644)
del os.getuid
try:
    own, read_loose = read(link), read(loose)
finally:
    os.getuid = real["getuid"]
done(own=own, loose=read_loose, mode=mode(os.path.join(loose, "repo-salt")), calls=[call for call in calls if call in ("chmod", "fchmod")])
`);
      expect(result.own).toMatch(HEX);
      expect(result.own).not.toBe(SEEDED);
      expect(result).toEqual({ own: result.own, loose: SEEDED, mode: 0o644, calls: [] });
    });

    it("reads a regular file where the platform has none of the three flags", () => {
      const result = python<{ salt: string; opens: unknown; expected: unknown }>(String.raw`
seed(salt_path, SEEDED)
del os.O_NOFOLLOW, os.O_NONBLOCK, os.O_NOCTTY
done(salt=read(), opens=opens_of(salt_path), expected=[[salt_path, os.O_RDONLY]])
`);
      expect(result.salt).toBe(SEEDED);
      expect(result.opens).toEqual(result.expected);
    });
  });
});
