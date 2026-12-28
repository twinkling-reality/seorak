/*
 * The darwin platform adapter (ADR 011 decision 5) against real APFS fixtures
 * in a fresh temp dir this file removes: private bytes through osascript,
 * clones, hard links in and out, symlinks never followed, resumable walks,
 * one process snapshot, listening ports, and the privacy and iCloud rules.
 * Skipped where there is no osascript.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  carriedWalkCost,
  createDarwinAdapter,
  jxaMeasureScript,
  MEASURE_SPAWN_DECODE_BYTES,
  MEASURE_SPAWN_ENTRY_CAP,
  MEASURE_WALK_FOLDER_BYTES,
  MEASURE_WALK_ROW_BYTES,
  MEASURE_WALK_WEIGHT,
  OSASCRIPT,
} from "../src/resources/platform/darwin.ts";
import { processesUnder, type PlatformAdapter } from "../src/resources/platform/types.ts";
import { MEMBER_MEASURE_BATCH } from "../src/resources/scanner.ts";
import { bareRepositoryShape, finishWalk, nameTest, resumableWalk, walkTree, type WalkResult, type WalkState } from "../src/resources/platform/walker.ts";
import { createLinuxAdapter } from "../src/resources/platform/linux.ts";
import { CREDENTIAL_NAME_SOURCES, folded, foldedUnremembered } from "../src/resources/protection.ts";
import { AUDIT_R5N2_CREDENTIAL_SPELLINGS, AUDIT_R5N2_OTHER_SPELLINGS } from "./fixtures/resources/audit-344c033c-r5n2.ts";
import { AUDIT_B1_LIGATURE_SPELLINGS } from "./fixtures/resources/audit-b1-22a1bd3b.ts";
import { AUDIT_344C033C_B3_PAIRS, AUDIT_U6B3B_FOLD_PAIRS } from "./fixtures/resources/audit-u6b3b-fold.ts";
import { compareFoldReport, FOLD_REPORT_SOURCE } from "./fixtures/resources/fold-report.ts";

const available = process.platform === "darwin" && existsSync(OSASCRIPT);
const OLD = new Date("2020-01-01T00:00:00.000Z");
const NEWEST = new Date("2025-01-01T00:00:00.000Z");

let base = "";
const allocated = (path: string) => Number(lstatSync(path).blocks) * 512;

/** The newest last change below `root` (not the root itself), as the walk reads it: mtime, or ctime when later, in whole ms. */
function newestChange(root: string): number {
  let newest = -Infinity;
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    newest = Math.max(newest, Math.floor(Math.max(stat.mtimeMs, stat.ctimeMs)));
    if (stat.isDirectory()) newest = Math.max(newest, newestChange(path));
  }
  return newest;
}

function write(path: string, bytes: number): string {
  writeFileSync(path, Buffer.alloc(bytes, 7));
  return path;
}

describe.skipIf(!available)("darwin adapter", () => {
  let tree = "";
  let outside = "";
  let expectedPrivate = 0;
  let expectedApparent = 0;
  /**
   * A spawn's budget in the at-the-cap 70 MB tests below: a hang guard, not a speed claim. No budget stops a listing
   * partway (a first listing always runs, and an oversize spawn is bounded by the cost cap alone). Each ASCII spawn
   * is one listing. The CJK and waiting-folder tests' ordinary spawns run two listings (the short path into the wide
   * folder), and the walker checks the clock between them, so there the budget could matter only after a listing of
   * 300 s, which is a hang. What they assert is decided by the entry and cost caps and the memory decoded under them,
   * never by how fast the machine is.
   *
   * Each test's own timeout, 600 s, is above a spawn's kill timer: the budget and 2 s for an ordinary spawn, and at
   * least 10 s and 2 s for an oversize one, so 302 s for either here. A hung spawn is killed and fails an assertion
   * inside the test, which then runs its finally.
   */
  const SPAWN_HANG_GUARD_MS = 300_000;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-darwin-")));
    tree = join(base, "tree");
    outside = join(base, "outside");
    mkdirSync(join(tree, "sub", "deep"), { recursive: true });
    mkdirSync(join(tree, "é 🙂 dir"));
    mkdirSync(outside);
    // Sizes whose bytes include 0x80 to 0x9F, which a lossy decoding would mangle.
    const unique = [
      write(join(tree, "unique.bin"), 150),
      write(join(tree, "big.bin"), 0x9f9f),
      write(join(tree, "é 🙂 dir", "naïve.txt"), 200),
      write(join(tree, "sub", "deep", "file.bin"), 5_000),
    ];
    write(join(tree, "linked-a"), 8_000);
    linkSync(join(tree, "linked-a"), join(tree, "sub", "linked-b"));
    write(join(outside, "shared-out"), 6_000);
    linkSync(join(outside, "shared-out"), join(tree, "shared"));
    write(join(outside, "huge.bin"), 1_000_000);
    symlinkSync(join(outside, "huge.bin"), join(tree, "link-out"));
    expectedPrivate = [...unique, join(tree, "linked-a")].reduce((sum, path) => sum + allocated(path), 0);
    expectedApparent = 150 + 0x9f9f + 200 + 5_000 + 8_000 + 8_000 + 6_000;
    for (const path of [
      ...unique,
      join(tree, "linked-a"),
      join(tree, "shared"),
      join(tree, "sub", "deep"),
      join(tree, "sub"),
      join(tree, "é 🙂 dir"),
    ]) {
      utimesSync(path, OLD, path.endsWith("file.bin") ? NEWEST : OLD);
    }
    lutimesSync(join(tree, "link-out"), OLD, OLD);
  });

  afterAll(() => {
    if (base !== "") rmSync(base, { recursive: true, force: true });
  });

  test("measures what removing a tree frees, without following links or counting outside hard links", async () => {
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const result = await adapter.measureTree(tree, { budgetMs: 10_000 });
    expect(result?.done).toBe(true);
    const measure = finishWalk(result!.state);
    expect(measure.privateBytes).toBe(expectedPrivate);
    expect(measure.apparentBytes).toBe(expectedApparent);
    expect(measure.files).toBe(7);
    expect(measure.dirs).toBe(3);
    expect(measure.symlinks).toBe(1);
    expect(measure.sharedHardLinks).toBe(1);
    expect(measure.unreadableDirs).toBe(0);
    // U6b3a B1 (a): the newest change, as the runner takes it: setting a time back moves the status change time to now.
    expect(measure.newestMtimeMs).toBe(newestChange(tree));
    expect(measure.newestMtimeMs).toBeGreaterThan(NEWEST.getTime());
  });

  test("a clone frees nothing on its own, and its clone id is reported", async (context) => {
    const dir = join(base, "clones");
    mkdirSync(dir);
    write(join(dir, "orig.bin"), 65_536);
    try {
      // Node cannot clone on darwin; cp -c is clonefile(2).
      execFileSync("/bin/cp", ["-c", join(dir, "orig.bin"), join(dir, "copy.bin")], { stdio: "ignore" });
    } catch {
      context.skip(); // Not APFS: nothing to show.
    }
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const measure = finishWalk((await adapter.measureTree(dir, { budgetMs: 10_000 }))!.state);
    expect(measure.allocatedBytes).toBeGreaterThanOrEqual(2 * 65_536);
    expect(measure.privateBytes).toBe(0);
    expect(measure.cloneIds).toHaveLength(1);
  });

  test("a walk resumes across calls to the same answer as one call", async () => {
    const dir = join(base, "resume");
    for (let i = 0; i < 6; i += 1) {
      mkdirSync(join(dir, `d${i}`), { recursive: true });
      write(join(dir, `d${i}`, "f.bin"), 1_000 + i);
    }
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const once = finishWalk((await adapter.measureTree(dir, { budgetMs: 10_000 }))!.state);
    // A zero budget reads one directory per call.
    let state: WalkState | null = null;
    let rounds = 0;
    let done = false;
    // Seven calls finish it; a stored state refused would start over at every call, so the loop stops at twenty.
    while (!done && rounds < 20) {
      const result = await adapter.measureTree(dir, { budgetMs: 0, resume: state });
      rounds += 1;
      expect(result).not.toBeNull();
      state = result!.state;
      done = result!.done;
    }
    expect(done).toBe(true);
    expect(rounds).toBe(7);
    expect(finishWalk(state!)).toEqual(once);
    expect(once.privateBytes).toBeGreaterThan(0);
  });

  test("measures many roots in one call, in order, until the budget runs out", async () => {
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const roots = [tree, join(tree, "big.bin"), join(base, "missing"), join(tree, "sub")];
    const results = await adapter.measureMany(
      roots.map((path) => ({ path })),
      { budgetMs: 10_000 },
    );
    expect(results).toHaveLength(4);
    expect(finishWalk(results![0]!.state).privateBytes).toBe(expectedPrivate);
    expect(finishWalk(results![1]!.state).files).toBe(1);
    expect(results![2]).toBeNull();
    expect(results![3]!.done).toBe(true);
    // A zero budget still finishes the first directory of the first root, then stops.
    const first = await adapter.measureMany(roots.map((path) => ({ path })), { budgetMs: 0 });
    expect(first).toHaveLength(1);
    expect(await adapter.measureMany([], { budgetMs: 10_000 })).toEqual([]);
  });

  test("a file root is measured as itself; a missing path or a missing osascript is null", async () => {
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const file = finishWalk((await adapter.measureTree(join(tree, "big.bin"), { budgetMs: 10_000 }))!.state);
    expect(file.files).toBe(1);
    expect(file.privateBytes).toBe(allocated(join(tree, "big.bin")));
    expect(await adapter.measureTree(join(base, "missing"), { budgetMs: 10_000 })).toBeNull();
    const noTool = createDarwinAdapter({ home: join(base, "home"), osascript: join(base, "no-osascript") });
    expect(await noTool.measureTree(tree, { budgetMs: 10_000 })).toBeNull();
  });

  test("never reads a privacy-protected folder, not even a registered repo inside one", async () => {
    const home = join(base, "home");
    const repo = join(home, "Documents", "proj");
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    write(join(repo, "node_modules", "x.js"), 300);
    mkdirSync(join(home, "dev"), { recursive: true });
    write(join(home, "dev", "y.js"), 300);
    mkdirSync(join(home, "Library", "Containers", "app"), { recursive: true });
    write(join(home, "Library", "Containers", "app", "z.db"), 300);
    mkdirSync(join(home, "Library", "Caches", "tool"), { recursive: true });
    write(join(home, "Library", "Caches", "tool", "c.bin"), 300);
    const adapter = createDarwinAdapter({ home });

    expect(await adapter.measureTree(join(repo, "node_modules"), { budgetMs: 10_000 })).toBeNull();
    expect(await adapter.measureTree(join(home, "Library", "Containers"), { budgetMs: 10_000 })).toBeNull();

    // Checked per directory: a walk that reaches a protected folder does not enter it.
    const walk = finishWalk((await adapter.measureTree(home, { budgetMs: 10_000 }))!.state);
    expect(walk.unreadableDirs).toBe(2);
    expect(walk.privateBytes).toBeNull();
    expect(walk.files).toBe(2);
  });

  test("a symlink into a protected folder, or another case of one, is null without running osascript", async () => {
    const home = join(base, "home-guard");
    mkdirSync(join(home, "Documents", "proj"), { recursive: true });
    mkdirSync(join(home, "dev"), { recursive: true });
    symlinkSync(join(home, "Documents", "proj"), join(home, "dev", "into-docs"));
    const marker = join(base, "osascript-ran");
    const fake = join(base, "fake-osascript");
    writeFileSync(fake, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(fake, 0o755);
    const adapter = createDarwinAdapter({ home, osascript: fake });
    for (const path of [join(home, "dev", "into-docs"), join(home, "dev", "into-docs", "x"), join(home, "documents", "proj")]) {
      expect(adapter.isPrivacyProtected(path), path).toBe(true);
      expect(await adapter.measureTree(path, { budgetMs: 10_000 }), path).toBeNull();
    }
    expect(existsSync(marker)).toBe(false);
  });

  test("a walk does not enter a protected folder spelled in another case, and an allowed symlink root is measured where it points", async () => {
    const home = join(base, "home-case");
    mkdirSync(join(home, "documents"), { recursive: true });
    write(join(home, "documents", "secret.txt"), 300);
    mkdirSync(join(home, "dev"), { recursive: true });
    write(join(home, "dev", "y.js"), 300);
    const adapter = createDarwinAdapter({ home });
    const walk = finishWalk((await adapter.measureTree(home, { budgetMs: 10_000 }))!.state);
    expect(walk.unreadableDirs).toBe(1);
    expect(walk.files).toBe(1);

    symlinkSync(tree, join(base, "tree-link"));
    const direct = finishWalk((await adapter.measureTree(tree, { budgetMs: 10_000 }))!.state);
    const viaLink = finishWalk((await adapter.measureTree(join(base, "tree-link"), { budgetMs: 10_000 }))!.state);
    expect(viaLink.privateBytes).toBe(direct.privateBytes);
    expect(viaLink.files).toBe(direct.files);
  });

  test("names the processes holding a path from one snapshot", async () => {
    const dir = join(base, "held");
    mkdirSync(dir);
    let child: ChildProcess | null = null;
    try {
      child = spawn(
        process.execPath,
        ["-e", "require('fs').openSync('held.log','a');process.stdout.write('ready\\n');setInterval(()=>{},1000)"],
        { cwd: dir, stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise<void>((resolve, reject) => {
        child!.stdout!.once("data", () => resolve());
        child!.once("exit", () => reject(new Error("child exited early")));
      });
      const pid = child.pid!;
      const adapter = createDarwinAdapter({ home: join(base, "home") });
      const snapshot = await adapter.processSnapshot({ timeoutMs: 20_000, pids: [pid] });
      expect(snapshot).not.toBeNull();
      expect(processesUnder(snapshot!, dir)).toEqual([
        expect.objectContaining({ pid, how: ["cwd", "open"] }),
      ]);
      const row = snapshot!.processes.find((p) => p.pid === pid);
      expect(row?.command).toBe("node");
      expect(Math.abs(row!.startedAtMs - Date.now())).toBeLessThan(60_000);

      const narrowed = await adapter.processSnapshot({ timeoutMs: 20_000, pids: [pid], underRoots: [tree] });
      expect(narrowed!.open.get(pid)).toBeUndefined();
      expect(narrowed!.cwd.get(pid)).toBe(dir);
      // Re-check of 362068bc, S1 (harness h3): narrowed to the folder spelled in another case, as the runner may ask, the
      // open file in it is kept, and the process is inside.
      const recased = join(base, "HELD");
      const asked = await adapter.processSnapshot({ timeoutMs: 20_000, pids: [pid], underRoots: [recased] });
      expect(asked!.open.get(pid)).toEqual([join(dir, "held.log")]);
      expect(processesUnder(asked!, recased)).toEqual([expect.objectContaining({ pid, how: ["cwd", "open"] })]);
    } finally {
      // Only the process this test spawned.
      child?.kill("SIGKILL");
    }
  });

  test("re-check of e5c4a4b1, B2: a process in, or with a file open in, a folder whose name lsof escapes is under that folder", async () => {
    // The audit's names, a control character lsof prints in caret notation, a literal caret before the same letter, and DEL.
    const names = ["live-caf\u00e9", "live-nfd-e\u0301", "live-emoji-\u{1F600}", "live-tab\tx", "live-back\\slash", "live-lit\\x41", "live-c\u0001x", "live-c^Ax", "live-del\u007fx", "live-nl\nx"];
    const root = join(base, "escaped");
    const files = names.map((name) => {
      mkdirSync(join(root, name), { recursive: true });
      return write(join(root, name, "held.log"), 1);
    });
    const cwd = join(root, "live-c\u0001x");
    let child: ChildProcess | null = null;
    try {
      child = spawn(
        process.execPath,
        ["-e", "for (const p of JSON.parse(process.argv[1])) require('fs').openSync(p,'r');process.stdout.write('ready\\n');setInterval(()=>{},1000)", JSON.stringify(files)],
        { cwd, stdio: ["ignore", "pipe", "ignore"] },
      );
      await new Promise<void>((resolve, reject) => {
        child!.stdout!.once("data", () => resolve());
        child!.once("exit", () => reject(new Error("child exited early")));
      });
      const pid = child.pid!;
      const adapter = createDarwinAdapter({ home: join(base, "home") });
      const snapshot = await adapter.processSnapshot({ timeoutMs: 20_000, pids: [pid] });
      expect(snapshot).not.toBeNull();
      for (const name of names) {
        // lsof prints the working directory's control character as ^A, so the literal ^A folder holds it too.
        const how = name === "live-c\u0001x" || name === "live-c^Ax" ? ["cwd", "open"] : ["open"];
        expect(processesUnder(snapshot!, join(root, name)), JSON.stringify(name)).toEqual([expect.objectContaining({ pid, how })]);
      }
      // Narrowed to the escaped folders, as the runner asks, the same names are kept.
      const narrowed = await adapter.processSnapshot({ timeoutMs: 20_000, pids: [pid], underRoots: names.map((name) => join(root, name)) });
      for (const name of names) {
        expect(processesUnder(narrowed!, join(root, name)).map((use) => use.pid), JSON.stringify(name)).toEqual([pid]);
      }
    } finally {
      // Only the process this test spawned.
      child?.kill("SIGKILL");
    }
  });

  test("reads listening ports by pid", async () => {
    const server: Server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const port = (server.address() as { port: number }).port;
      const adapter = createDarwinAdapter({ home: join(base, "home") });
      const ports = await adapter.listeningPorts({ timeoutMs: 20_000, pids: [process.pid] });
      expect(ports).toContainEqual({ pid: process.pid, port, address: "127.0.0.1" });
      expect(await adapter.listeningPorts({ timeoutMs: 20_000, pids: [] })).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("birth time and volume space come from the filesystem", () => {
    const adapter = createDarwinAdapter({ home: join(base, "home") });
    const before = Date.now();
    const path = write(join(base, "born.bin"), 10);
    const born = adapter.birthTimeMs(path);
    expect(born).not.toBeNull();
    expect(Math.abs(born! - before)).toBeLessThan(5_000);
    expect(adapter.birthTimeMs(join(base, "missing"))).toBeNull();
    const space = adapter.volumeSpace(base);
    expect(space!.totalBytes).toBeGreaterThan(0);
    expect(space!.freeBytes).toBeGreaterThan(0);
    expect(space!.freeBytes).toBeLessThanOrEqual(space!.totalBytes);
  });

  describe("what a walk finds inside", () => {
    /** A checkout's `.git` file at the top, a nested `.git` folder, a bare mirror, and credential names, hidden and shouted. */
    function findsTree(): string {
      const root = join(base, "finds");
      mkdirSync(join(root, "sub", ".git", "objects"), { recursive: true });
      mkdirSync(join(root, "mirror.git", "objects"), { recursive: true });
      mkdirSync(join(root, "mirror.git", "refs"), { recursive: true });
      writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
      writeFileSync(join(root, "sub", ".git", "HEAD"), "ref: refs/heads/main\n");
      writeFileSync(join(root, "mirror.git", "HEAD"), "ref: refs/heads/main\n");
      for (const name of ["credentials.json", ".hidden.pem", "SERVER.KEY", "plain.txt"]) write(join(root, name), 10);
      write(join(root, "sub", ".env.local"), 10);
      return root;
    }

    test("finds checkouts, bare repositories and credential names, as the linux walk does", async () => {
      const root = findsTree();
      const darwin = await createDarwinAdapter({ home: join(base, "home") }).measureTree(root, { budgetMs: 10_000 });
      const linux = await createLinuxAdapter({ fsType: () => 0xef53 }).measureTree(root, { budgetMs: 10_000 });
      expect(darwin?.done).toBe(true);
      expect(linux?.done).toBe(true);
      const mac = finishWalk(darwin!.state);
      expect(mac.git).toEqual({ atRoot: true, below: 1, bare: 1 });
      expect(mac.credentialNames).toBe(4);
      const other = finishWalk(linux!.state);
      expect({ git: other.git, credentialNames: other.credentialNames }).toEqual({ git: mac.git, credentialNames: mac.credentialNames });
    });

    // This volume takes the sharp s spellings and ss for one name, so each is in a folder of its own.
    test("re-check of 344c033c, R5-N2: counts each spelling of a catalog name with \u00df or \u1e9e for ss, as the linux walk does", async () => {
      const root = join(base, "sharp");
      AUDIT_R5N2_CREDENTIAL_SPELLINGS.forEach(([name], index) => {
        mkdirSync(join(root, String(index)), { recursive: true });
        write(join(root, String(index), name), 10);
      });
      AUDIT_R5N2_OTHER_SPELLINGS.forEach(([name], index) => mkdirSync(join(root, `other-${index}`, name), { recursive: true }));
      const darwin = await createDarwinAdapter({ home: join(base, "home") }).measureTree(root, { budgetMs: 10_000 });
      const linux = await createLinuxAdapter({ fsType: () => 0xef53 }).measureTree(root, { budgetMs: 10_000 });
      expect(darwin?.done).toBe(true);
      expect(linux?.done).toBe(true);
      expect(finishWalk(darwin!.state).credentialNames).toBe(AUDIT_R5N2_CREDENTIAL_SPELLINGS.length);
      expect(finishWalk(linux!.state).credentialNames).toBe(AUDIT_R5N2_CREDENTIAL_SPELLINGS.length);
    });

    // This volume takes a ligature and its letters for one name, so each is in a folder of its own.
    test("audit of B1 (22a1bd3b), S1: counts each ligature spelling of a catalog name, as the linux walk does", async () => {
      const root = join(base, "ligature");
      AUDIT_B1_LIGATURE_SPELLINGS.forEach(([name], index) => {
        mkdirSync(join(root, String(index)), { recursive: true });
        write(join(root, String(index), name), 10);
      });
      const darwin = await createDarwinAdapter({ home: join(base, "home") }).measureTree(root, { budgetMs: 10_000 });
      const linux = await createLinuxAdapter({ fsType: () => 0xef53 }).measureTree(root, { budgetMs: 10_000 });
      expect(darwin?.done).toBe(true);
      expect(linux?.done).toBe(true);
      expect(finishWalk(darwin!.state).credentialNames).toBe(AUDIT_B1_LIGATURE_SPELLINGS.length);
      expect(finishWalk(linux!.state).credentialNames).toBe(AUDIT_B1_LIGATURE_SPELLINGS.length);
    });

    test("checkout names match whatever their case, as git on a case-insensitive volume reads them, on linux too (U6b3a B1 (g))", async () => {
      const root = join(base, "cased");
      mkdirSync(join(root, "sub", ".GIT"), { recursive: true });
      mkdirSync(join(root, "mirror", "Objects"), { recursive: true });
      writeFileSync(join(root, ".Git"), "gitdir: /elsewhere\n");
      writeFileSync(join(root, "mirror", "Head"), "ref: refs/heads/main\n");
      const darwin = await createDarwinAdapter({ home: join(base, "home") }).measureTree(root, { budgetMs: 10_000 });
      expect(darwin?.done).toBe(true);
      expect(finishWalk(darwin!.state).git).toEqual({ atRoot: true, below: 1, bare: 1 });
      const linux = await createLinuxAdapter({ fsType: () => 0xef53 }).measureTree(root, { budgetMs: 10_000 });
      expect(finishWalk(linux!.state).git).toEqual({ atRoot: true, below: 1, bare: 1 });
    });

    test("the walk is sent the credential catalog's patterns, and no name from disk", async () => {
      const root = findsTree();
      const dir = mkdtempSync(join(base, "argv-"));
      const dump = join(dir, "argv");
      const wrapper = join(dir, "osascript");
      writeFileSync(wrapper, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > ${JSON.stringify(dump)}\nexec ${OSASCRIPT} "$@"\n`);
      chmodSync(wrapper, 0o755);
      const result = await createDarwinAdapter({ home: join(base, "home"), osascript: wrapper }).measureTree(root, { budgetMs: 10_000 });
      expect(result?.done).toBe(true);
      const args = readFileSync(dump, "utf8").split("\0").slice(0, -1);
      // -l JavaScript -e <script> <budget> <mode> <entry cap> <cost cap> <protected roots> <credential sources> <uid> <roots...>
      expect(args.slice(0, 2)).toEqual(["-l", "JavaScript"]);
      expect(args.slice(5, 8)).toEqual(["list", String(MEASURE_SPAWN_ENTRY_CAP), String(MEASURE_SPAWN_DECODE_BYTES)]);
      expect(args[9]).toBe(JSON.stringify(CREDENTIAL_NAME_SOURCES));
      expect(args[10]).toBe(String(process.getuid!()));
      expect(args.slice(11)).toEqual([root]);
      for (const name of ["credentials.json", "hidden", "SERVER", "env.local", "mirror"]) expect(args[9]).not.toContain(name);
    });
  });

  describe("the walk's memory", () => {
    /** The highest peak resident memory in MB of the osascript children the calls spawn, read by /usr/bin/time. */
    async function childPeakMb(call: (adapter: PlatformAdapter) => Promise<void>, spawns = 1): Promise<number> {
      const dir = mkdtempSync(join(base, "time-"));
      const report = join(dir, "time.txt");
      const wrapper = join(dir, "osascript");
      writeFileSync(wrapper, `#!/bin/sh\nexec /usr/bin/time -a -l -o ${JSON.stringify(report)} ${OSASCRIPT} "$@"\n`);
      chmodSync(wrapper, 0o755);
      await call(createDarwinAdapter({ home: join(base, "home"), osascript: wrapper }));
      const peaks = [...readFileSync(report, "utf8").matchAll(/(\d+)\s+maximum resident set size/g)].map((match) => Number(match[1]));
      expect(peaks, "time reported a peak for every spawn").toHaveLength(spawns);
      return Math.max(...peaks) / (1024 * 1024);
    }

    test("one root holding 512 folders stays under 80 MB: each listing decodes only what it filled", async () => {
      const wide = join(base, "wide");
      for (let i = 0; i < 512; i += 1) {
        mkdirSync(join(wide, `d${i}`), { recursive: true });
        write(join(wide, `d${i}`, "f"), 100);
      }
      let files = 0;
      const peak = await childPeakMb(async (adapter) => {
        const result = await adapter.measureTree(wide, { budgetMs: 60_000 });
        expect(result?.done).toBe(true);
        files = finishWalk(result!.state).files;
      });
      expect(files).toBe(512);
      expect(peak).toBeLessThan(80);
    });

    test("a member batch of roots in one spawn stays under 80 MB", async () => {
      const many = join(base, "many");
      const roots: string[] = [];
      for (let i = 0; i < MEMBER_MEASURE_BATCH; i += 1) {
        roots.push(join(many, `r${String(i).padStart(4, "0")}`));
        mkdirSync(roots[i]!, { recursive: true });
        write(join(roots[i]!, "f"), 100);
      }
      const peak = await childPeakMb(async (adapter) => {
        const results = await adapter.measureMany(roots.map((path) => ({ path })), { budgetMs: 60_000 });
        expect(results?.length).toBe(MEMBER_MEASURE_BATCH);
        expect(results!.every((result) => result?.done === true && finishWalk(result.state).files === 1)).toBe(true);
      });
      expect(peak).toBeLessThan(80);
    });

    test("names longer than the first window still list in full, in a few growing reads", async () => {
      const long = join(base, "long-names");
      mkdirSync(long);
      let apparent = 0;
      for (let i = 0; i < 300; i += 1) {
        const name = `${String(i).padStart(3, "0")}-${"n".repeat(200)}-é`;
        write(join(long, name), 10 + i);
        apparent += 10 + i;
      }
      let measured: ReturnType<typeof finishWalk> | null = null;
      const peak = await childPeakMb(async (adapter) => {
        const result = await adapter.measureTree(long, { budgetMs: 60_000 });
        expect(result?.done).toBe(true);
        measured = finishWalk(result!.state);
      });
      expect(measured!.files).toBe(300);
      expect(measured!.apparentBytes).toBe(apparent);
      expect(peak).toBeLessThan(80);
    });

    test("a lone entry with a long name, as a root and inside a folder, outgrows the smallest window", async () => {
      const lone = join(base, "lone");
      mkdirSync(lone);
      // One record of more than 256 bytes: 108 fixed bytes and a 240-byte name.
      const file = join(lone, `${"n".repeat(238)}-é`);
      write(file, 77);
      const adapter = createDarwinAdapter({ home: join(base, "home") });
      for (const root of [lone, file]) {
        const result = await adapter.measureTree(root, { budgetMs: 60_000 });
        expect(result?.done, root).toBe(true);
        const measured = finishWalk(result!.state);
        expect(measured.files, root).toBe(1);
        expect(measured.apparentBytes, root).toBe(77);
      }
    });

    // 600 s: above a spawn's 302 s kill timer (SPAWN_HANG_GUARD_MS), so a hung spawn fails inside the test.
    test("the worst a spawn can hold stays at or under 70 MB: names of 255 CJK characters, the longest a name can be in bytes", { timeout: 600_000 }, async () => {
      // 751 bytes of UTF-8 a name. x lists under the entry cap but past the cost cap, so an ordinary spawn
      // drops it to wait, and an oversize spawn finds it too big alone: two spawns, each stopped at the cost cap.
      const root = join(base, "worst");
      const x = join(root, "x");
      mkdirSync(x, { recursive: true });
      try {
        const name = (i: number) => `${String(i).padStart(6, "0")}-${"\u4e00".repeat(248)}`;
        for (let i = 0; i < 8_000; i += 1) writeFileSync(join(x, name(i)), "");
        let measured: ReturnType<typeof finishWalk> | null = null;
        const peak = await childPeakMb(async (adapter) => {
          const first = await adapter.measureTree(root, { budgetMs: SPAWN_HANG_GUARD_MS });
          expect(first?.done).toBe(false);
          expect(first!.state.oversize).toEqual(["x"]);
          const second = await adapter.measureTree(root, { budgetMs: SPAWN_HANG_GUARD_MS, resume: first!.state });
          expect(second?.done).toBe(true);
          measured = finishWalk(second!.state);
        }, 2);
        expect(measured!.unreadableDirs).toBe(1);
        expect(measured!.privateBytes).toBeNull();
        expect(peak).toBeLessThanOrEqual(70);
        // The cost cap and nothing else stopped both, by a spawn's own answer: under twice the cap, one ordinary spawn lists x whole.
        const doubled = await createDarwinAdapter({ home: join(base, "home"), decodeCap: 2 * MEASURE_SPAWN_DECODE_BYTES }).measureTree(root, { budgetMs: SPAWN_HANG_GUARD_MS });
        expect(doubled?.done).toBe(true);
        expect(finishWalk(doubled!.state)).toMatchObject({ files: 8_000, unreadableDirs: 0 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    // 600 s: above a spawn's 302 s kill timer (SPAWN_HANG_GUARD_MS), so a hung spawn fails inside the test.
    test("an oversize spawn at the cost cap stays at or under 70 MB for 255-character ASCII names, and lists what fits", { timeout: 600_000 }, async () => {
      // 384 bytes a record and about 395 of decode cost a name: one folder of these names fits in the cost cap at
      // 12,000 (0.91 of it) and not grown to 16,000 (1.2 of it, about 20% past); both are over the entry cap. Past the
      // cap a spawn decodes nothing more (listDir's early stop, pinned in the scripted harness below), so 16,000
      // names hold what any more would.
      const root = join(base, "ascii-255");
      const folder = join(root, "names");
      mkdirSync(folder, { recursive: true });
      try {
        const name = (i: number) => `${String(i).padStart(6, "0")}-${"n".repeat(248)}`;
        const fill = (from: number, to: number) => {
          for (let i = from; i < to; i += 1) writeFileSync(join(folder, name(i)), "");
        };
        const measured: Array<ReturnType<typeof finishWalk>> = [];
        // An ordinary spawn drops the folder to wait, and an oversize spawn takes it.
        const measureFolder = async (adapter: PlatformAdapter) => {
          const first = await adapter.measureTree(folder, { budgetMs: SPAWN_HANG_GUARD_MS });
          expect(first?.done).toBe(false);
          expect(first!.state.oversize).toEqual([""]);
          const second = await adapter.measureTree(folder, { budgetMs: SPAWN_HANG_GUARD_MS, resume: first!.state });
          expect(second?.done).toBe(true);
          measured.push(finishWalk(second!.state));
        };
        fill(0, 12_000);
        const fits = await childPeakMb(measureFolder, 2);
        fill(12_000, 16_000);
        const over = await childPeakMb(measureFolder, 2);
        expect(measured[0]).toMatchObject({ files: 12_000, unreadableDirs: 0 });
        expect(measured[1]).toMatchObject({ unreadableDirs: 1, privateBytes: null });
        expect(Math.max(fits, over)).toBeLessThanOrEqual(70);
        // The 16,000 are past the cap by a spawn's own answer: under twice the cap, the same two spawns list them all.
        const doubled = createDarwinAdapter({ home: join(base, "home"), decodeCap: 2 * MEASURE_SPAWN_DECODE_BYTES });
        await measureFolder(doubled);
        expect(measured[2]).toMatchObject({ files: 16_000, unreadableDirs: 0 });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("U4d fix: the walk's own memory", () => {
    // 600 s: above a spawn's 302 s kill timer (SPAWN_HANG_GUARD_MS), so a hung spawn fails inside the test.
    test("a folder whose waiting folders would make a 4 MB walk keeps every spawn at or under 70 MB, and is not measured", { timeout: 600_000 }, async () => {
      // 6,500 folders with 614-byte paths: a walk charged a byte a byte held 79 to 86 MB making and carrying it.
      const root = join(base, "walk-memory");
      const wide = join(root, "a".repeat(200), "b".repeat(200), "c".repeat(200), "wide");
      mkdirSync(wide, { recursive: true });
      try {
        for (let i = 0; i < 6_500; i += 1) mkdirSync(join(wide, String(i).padStart(6, "0")));
        const dir = mkdtempSync(join(base, "time-"));
        const report = join(dir, "time.txt");
        const wrapper = join(dir, "osascript");
        writeFileSync(wrapper, `#!/bin/sh\nexec /usr/bin/time -a -l -o ${JSON.stringify(report)} ${OSASCRIPT} "$@"\n`);
        chmodSync(wrapper, 0o755);
        const adapter = createDarwinAdapter({ home: join(base, "home"), osascript: wrapper });
        let result = await adapter.measureTree(root, { budgetMs: SPAWN_HANG_GUARD_MS });
        for (let call = 0; call < 10 && result !== null && !result.done; call += 1) {
          result = await adapter.measureTree(root, { budgetMs: SPAWN_HANG_GUARD_MS, resume: result.state });
        }
        expect(result!.done).toBe(true);
        expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, dirs: 4, privateBytes: null });
        const peaks = [...readFileSync(report, "utf8").matchAll(/(\d+)\s+maximum resident set size/g)].map((match) => Number(match[1]) / (1024 * 1024));
        expect(peaks).toHaveLength(2);
        expect(Math.max(...peaks)).toBeLessThanOrEqual(70);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  describe("U4d4: a walk is complete only when every folder listed in full on the root's volume", () => {
    const home = () => join(base, "home");
    /** A folder of `count` names of 248 Hangul syllables, which listings return short without an error. */
    function hangul(dir: string, count: number): string {
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < count; i += 1) writeFileSync(join(dir, `${String(i).padStart(6, "0")}-${"\uAC00".repeat(248)}`), "");
      return dir;
    }

    test("each folder's device and entry count come from the listing that found it", async () => {
      const root = join(base, "counts");
      mkdirSync(join(root, "three"), { recursive: true });
      for (const name of ["a", "b", "c"]) write(join(root, "three", name), 10);
      mkdirSync(join(root, "empty"));
      const adapter = createDarwinAdapter({ home: home() });
      // A budget of nothing: the root's listing, then a stop, with the counts waiting beside their folders.
      const first = await adapter.measureTree(root, { budgetMs: 0 });
      expect(first!.done).toBe(false);
      expect(first!.state).toMatchObject({ v: 8, rootDevice: Number(lstatSync(root).dev), mounts: 0 });
      const waiting = Object.fromEntries(first!.state.stack.map((rel, index) => [rel, first!.state.stackFacts[index]]));
      const facts = (name: string, count: number) => [count, Number(lstatSync(join(root, name)).dev), Number(lstatSync(join(root, name)).ino)];
      expect(waiting).toEqual({ three: facts("three", 3), empty: facts("empty", 0) });
      const done = await adapter.measureTree(root, { budgetMs: 10_000, resume: first!.state });
      const state = done!.state;
      expect(done!.done).toBe(true);
      expect(finishWalk(state)).toMatchObject({ files: 3, dirs: 2, unreadableDirs: 0, mounts: 0, privateBytes: 3 * allocated(join(root, "three", "a")) });
      expect(state.stackFacts).toEqual([]);
    });

    test("a listing that comes back short without an error is unreadable, never complete: as a folder inside and as the root", async () => {
      const count = 500;
      const outer = join(base, "short");
      const inner = hangul(join(outer, "names"), count);
      write(join(outer, "beside.bin"), 10);
      const adapter = createDarwinAdapter({ home: home() });
      for (const root of [outer, inner]) {
        const result = await adapter.measureTree(root, { budgetMs: 60_000 });
        expect(result!.done, root).toBe(true);
        const measure = finishWalk(result!.state);
        const listed = measure.files - (root === outer ? 1 : 0);
        // Whatever this macOS lists, a measure that calls itself whole counted every name.
        if (measure.unreadableDirs === 0) expect(listed, root).toBe(count);
        else expect(measure.privateBytes, root).toBeNull();
        // On the macOS this was written on (26), the listing stops at 306 names.
        expect(measure.unreadableDirs, root).toBe(1);
      }
    });

    test("a stored walk of an older version starts over from the root's own facts", async () => {
      const root = join(base, "older");
      mkdirSync(join(root, "sub"), { recursive: true });
      const unique = write(join(root, "sub", "a.bin"), 5_000);
      const v3 = { v: 3, stack: ["sub"], oversize: [], apparent: 0, allocated: 0, privateSingle: 0, privateKnown: true, files: 0, dirs: 1, symlinks: 0, others: 0, newestMtimeMs: null, datalessFiles: 0, datalessDirs: 0, unreadable: 0, multiLinks: [], cloneIds: [], entries: 1, gitAtRoot: false, gitBelow: 0, bareRepos: 0, credentialNames: 0 };
      const v4 = { ...v3, v: 4, rootDevice: Number(lstatSync(root).dev), mounts: 0, expected: { "/sub": 1 } };
      // Version 5 took no status change time, owner or mode.
      const v5 = { ...v3, v: 5, rootDevice: Number(lstatSync(root).dev), mounts: 0, stackFacts: [[null, null, null]], oversizeFacts: [] };
      for (const old of [v3, v4, v5]) {
        const result = await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 10_000, resume: old as unknown as WalkState });
        expect(result!.state, `v${old.v}`).toMatchObject({ v: 8, rootDevice: Number(lstatSync(root).dev), mounts: 0 });
        expect(finishWalk(result!.state).privateBytes).toBe(allocated(unique));
      }
    });
  });

  describe("the entry cap", () => {
    const home = () => join(base, "home");

    /** A root listing four entries, a, b, c, and top, each folder two deep. */
    function capTree(name: string): string {
      const tree = join(base, name);
      for (const dir of ["a", "b", "c"]) {
        mkdirSync(join(tree, dir, "deep"), { recursive: true });
        write(join(tree, dir, "f"), 10);
        write(join(tree, dir, "deep", "g"), 20);
      }
      write(join(tree, "top"), 5);
      return tree;
    }

    test("a walk the cap stops is reported exactly as one the budget stops, and resumes to the same total", async () => {
      const first = capTree("cap-first");
      const second = capTree("cap-second");
      const roots = [{ path: first }, { path: second }];
      // A spent budget stops after the first folder; a cap of the root's four entries stops at the same place.
      const byBudget = await createDarwinAdapter({ home: home() }).measureMany(roots, { budgetMs: 0 });
      const byCap = await createDarwinAdapter({ home: home(), entryCap: 4 }).measureMany(roots, { budgetMs: 60_000 });
      expect(byBudget).toHaveLength(1);
      expect(byBudget![0]!.done).toBe(false);
      expect(byCap).toEqual(byBudget);

      const adapter = createDarwinAdapter({ home: home() });
      const whole = finishWalk((await adapter.measureTree(first, { budgetMs: 60_000 }))!.state);
      for (const stopped of [byBudget![0]!, byCap![0]!]) {
        const resumed = await adapter.measureTree(first, { budgetMs: 60_000, resume: stopped.state });
        expect(resumed?.done).toBe(true);
        expect(finishWalk(resumed!.state)).toEqual(whole);
      }
    });

    /** A root holding a folder over a 50-entry cap, with a checkout, a credential name, a link out and half a hard-link pair, beside a small folder. */
    function overTree(name: string): string {
      const tree = join(base, name);
      mkdirSync(join(tree, "big", ".git"), { recursive: true });
      mkdirSync(join(tree, "small"));
      for (let i = 0; i < 120; i += 1) write(join(tree, "big", `f${String(i).padStart(3, "0")}`), 10 + i);
      write(join(tree, "big", "credentials.json"), 10);
      symlinkSync(join(base, "outside", "huge.bin"), join(tree, "big", "link-out"));
      write(join(tree, "big", "pair-a"), 3_000);
      linkSync(join(tree, "big", "pair-a"), join(tree, "small", "pair-b"));
      write(join(tree, "small", "s"), 20);
      write(join(tree, "top"), 5);
      return tree;
    }

    async function walkToEnd(adapter: PlatformAdapter, root: string, first: WalkResult) {
      let result: WalkResult | null = first;
      let calls = 1;
      while (result !== null && !result.done && calls < 8) {
        result = await adapter.measureTree(root, { budgetMs: 60_000, resume: result.state });
        calls += 1;
      }
      expect(result?.done).toBe(true);
      return { measure: finishWalk(result!.state), calls };
    }

    test("a folder holding more entries than the cap waits for a spawn of its own, and the walk ends as one uncapped walk does", async () => {
      const tree = overTree("over-cap");
      const whole = finishWalk((await createDarwinAdapter({ home: home() }).measureTree(tree, { budgetMs: 60_000 }))!.state);
      expect(whole.files).toBe(125);
      expect(whole.git).toEqual({ atRoot: false, below: 1, bare: 0 });
      expect(whole.credentialNames).toBe(1);
      expect(whole.privateBytes).not.toBeNull();

      const adapter = createDarwinAdapter({ home: home(), entryCap: 50 });
      const first = await adapter.measureTree(tree, { budgetMs: 60_000 });
      expect(first?.done).toBe(false);
      expect(first!.state.oversize).toEqual(["big"]);
      expect(first!.state.unreadable).toBe(0);
      // Nothing of the dropped listing was counted.
      expect(first!.state.files).toBeLessThanOrEqual(3);
      const { measure } = await walkToEnd(adapter, tree, first!);
      expect(measure).toEqual(whole);
    });

    test("a folder too big for an oversize spawn on its own is not measured, so its tree's size stays unknown", async () => {
      const tree = overTree("over-cost");
      const adapter = createDarwinAdapter({ home: home(), entryCap: 50, decodeCap: 16 * 1024 });
      const first = await adapter.measureTree(tree, { budgetMs: 60_000 });
      expect(first!.state.oversize).toEqual(["big"]);
      const { measure } = await walkToEnd(adapter, tree, first!);
      expect(measure.unreadableDirs).toBe(1);
      expect(measure.privateBytes).toBeNull();
      expect(measure.git).toBeNull();
      expect(measure.credentialNames).toBeNull();
      expect(measure.files).toBe(3);
    });

    test("an oversize spawn lists the waiting folder and nothing else; the rest of the walk goes back to ordinary spawns", async () => {
      const tree = join(base, "two-over");
      for (const dir of ["a", "b"]) {
        mkdirSync(join(tree, dir, "inner"), { recursive: true });
        for (let i = 0; i < 1_000; i += 1) write(join(tree, dir, `f${String(i).padStart(4, "0")}`), 1);
        write(join(tree, dir, "inner", "g"), 2);
      }
      const whole = finishWalk((await createDarwinAdapter({ home: home() }).measureTree(tree, { budgetMs: 60_000 }))!.state);
      const dir = mkdtempSync(join(base, "modes-"));
      const dump = join(dir, "modes");
      const wrapper = join(dir, "osascript");
      // Each spawn's mode is its sixth argument: -l JavaScript -e <script> <budget> <mode>.
      writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$6" >> ${JSON.stringify(dump)}\nexec ${OSASCRIPT} "$@"\n`);
      chmodSync(wrapper, 0o755);
      const adapter = createDarwinAdapter({ home: home(), entryCap: 500, osascript: wrapper });
      let result = await adapter.measureTree(tree, { budgetMs: 60_000 });
      const waiting: string[][] = [result!.state.oversize];
      while (result !== null && !result.done && waiting.length < 10) {
        result = await adapter.measureTree(tree, { budgetMs: 60_000, resume: result.state });
        waiting.push(result!.state.oversize);
      }
      expect(result?.done).toBe(true);
      expect(readFileSync(dump, "utf8").trim().split("\n")).toEqual(["list", "oversize", "list", "oversize", "list"]);
      expect(waiting.map((list) => list.length)).toEqual([1, 0, 1, 0, 0]);
      expect(finishWalk(result!.state)).toEqual(whole);
      expect(whole.files).toBe(2_002);
    });

    test("measuring many answers the walks before one with waiting folders, and that walk alone in a spawn of its own", async () => {
      const waitingRoot = overTree("prefix-waiting");
      const before = capTree("prefix-before");
      const after = capTree("prefix-after");
      const adapter = createDarwinAdapter({ home: home(), entryCap: 50 });
      const stopped = await adapter.measureTree(waitingRoot, { budgetMs: 60_000 });
      expect(stopped!.state.oversize).toEqual(["big"]);
      const refused = join(home(), "Documents", "repo");
      const items = [
        { path: before },
        { path: waitingRoot, resume: stopped!.state },
        { path: refused },
        { path: after },
      ];
      const one = await adapter.measureMany(items, { budgetMs: 60_000 });
      expect(one).toHaveLength(1);
      expect(one![0]!.done).toBe(true);
      const two = await adapter.measureMany(items.slice(1), { budgetMs: 60_000 });
      // The waiting walk alone; the refused path after it is answered null without a spawn; the rest waits.
      expect(two).toHaveLength(2);
      expect(two![0]!.state.oversize).toEqual([]);
      expect(two![1]).toBeNull();
      const three = await adapter.measureMany(items.slice(3), { budgetMs: 60_000 });
      expect(three).toHaveLength(1);
      expect(three![0]!.done).toBe(true);
    });

    test("every decode costs a fixed overhead beyond its bytes, so many small folders stop a spawn too, and no later root starts", async () => {
      const tree = join(base, "many-small");
      for (let i = 0; i < 200; i += 1) {
        mkdirSync(join(tree, `d${String(i).padStart(3, "0")}`), { recursive: true });
        write(join(tree, `d${String(i).padStart(3, "0")}`, "f"), 1);
      }
      const other = capTree("many-small-other");
      const whole = finishWalk((await createDarwinAdapter({ home: home() }).measureTree(tree, { budgetMs: 60_000 }))!.state);
      // 202 decodes: their windows alone come to 72 KB, and 85 KB with a decode's overhead.
      const adapter = createDarwinAdapter({ home: home(), decodeCap: 78_000 });
      const first = await adapter.measureMany([{ path: tree }, { path: other }], { budgetMs: 60_000 });
      expect(first).toHaveLength(1);
      expect(first![0]!.done).toBe(false);
      expect(first![0]!.state.oversize).toHaveLength(1);
      const { measure } = await walkToEnd(adapter, tree, first![0]!);
      // The dropped folder counts once, from the spawn that listed it whole.
      expect(measure).toEqual(whole);
      expect(whole.files).toBe(200);
    });

    test("a child's answer without the waiting list, or its facts, or of another walker version, is no answer", async () => {
      const dir = mkdtempSync(join(base, "malformed-"));
      const answer = async (name: string, state: unknown) => {
        const fake = join(dir, name);
        writeFileSync(fake, `#!/bin/sh\ncat > /dev/null\nprintf '%s' ${JSON.stringify(JSON.stringify([{ done: true, state }]))}\n`);
        chmodSync(fake, 0o755);
        return createDarwinAdapter({ home: home(), osascript: fake }).measureMany([{ path: tree }], { budgetMs: 1_000 });
      };
      const whole = { v: 8, stack: ["a"], stackFacts: [[1, 2, 3]], oversize: ["b"], oversizeFacts: [[null, 2, 4]] };
      expect(await answer("whole", whole)).toEqual([{ done: true, state: whole }]);
      for (const [name, state] of [
        ["no-list", { ...whole, oversize: undefined }],
        ["no-facts", { ...whole, stackFacts: undefined }],
        ["no-waiting-facts", { ...whole, oversizeFacts: undefined }],
        ["facts-as-map", { ...whole, stackFacts: { a: [1, 2, 3] } }],
        ["facts-short", { ...whole, stackFacts: [] }],
        ["waiting-facts-long", { ...whole, oversizeFacts: [[null, 2, 4], [null, 2, 5]] }],
        ["facts-not-three", { ...whole, stackFacts: [[1, 2]] }],
        ["facts-of-text", { ...whole, oversizeFacts: [["1", 2, 4]] }],
        // Every field this version needs, from a walker of an earlier one.
        ["prev", { ...whole, v: 7 }],
        ["old", { ...whole, v: 5 }],
        ["older", { ...whole, v: 4, expected: {} }],
        ["oldest", { v: 3, stack: [], oversize: [] }],
      ] as const) {
        expect(await answer(name, state), name).toEqual([null]);
      }
    });

    test("an oversize spawn gets the time its first listing needs, whatever the pass has left", async () => {
      const tree = overTree("over-late");
      const adapter = createDarwinAdapter({ home: home(), entryCap: 50 });
      const first = await adapter.measureTree(tree, { budgetMs: 60_000 });
      expect(first!.state.oversize).toEqual(["big"]);
      // An osascript slower to start than an ordinary spawn's grace with nothing left in the pass.
      const dir = mkdtempSync(join(base, "slow-"));
      const slow = join(dir, "osascript");
      writeFileSync(slow, `#!/bin/sh\nsleep 3\nexec ${OSASCRIPT} "$@"\n`);
      chmodSync(slow, 0o755);
      const late = createDarwinAdapter({ home: home(), entryCap: 50, osascript: slow });
      expect(await late.measureTree(tree, { budgetMs: 0 })).toBeNull();
      const listed = await late.measureTree(tree, { budgetMs: 0, resume: first!.state });
      expect(listed?.state.oversize).toEqual([]);
      expect(listed!.state.unreadable).toBe(0);
    });
  });

  describe("U4d fix: a folder is listed only while it is the one its listing found, and a carried walk is charged to its spawn", () => {
    const home = () => join(base, "home");

    /** root/a/b holding one file, walked one listing a call until a/b waits. */
    async function queued(name: string) {
      const root = join(base, name);
      mkdirSync(join(root, "a", "b"), { recursive: true });
      write(join(root, "a", "b", "kept.bin"), 3_000);
      const adapter = createDarwinAdapter({ home: home() });
      const first = await adapter.measureTree(root, { budgetMs: 0 });
      const second = await adapter.measureTree(root, { budgetMs: 0, resume: first!.state });
      expect(second!.state.stack).toEqual(["a/b"]);
      return { root, adapter, state: JSON.parse(JSON.stringify(second!.state)) as WalkState };
    }

    test("a folder above a waiting one swapped for a link to another folder: the waiting one is unreadable, and nothing found there is counted", async () => {
      const { root, adapter, state } = await queued("swap-above");
      const elsewhere = join(base, "swap-above-elsewhere");
      mkdirSync(join(elsewhere, "b", ".git"), { recursive: true });
      write(join(elsewhere, "b", "credentials.json"), 10);
      renameSync(join(root, "a"), join(base, "swap-above-aside"));
      symlinkSync(elsewhere, join(root, "a"));
      const result = await adapter.measureTree(root, { budgetMs: 60_000, resume: state });
      expect(result!.done).toBe(true);
      expect(result!.state.gitBelow).toBe(0);
      expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
    });

    test("a waiting folder moved out and a link to it left in its place is unreadable, never followed", async () => {
      const { root, adapter, state } = await queued("swap-last");
      const moved = join(base, "swap-last-moved");
      renameSync(join(root, "a", "b"), moved);
      symlinkSync(moved, join(root, "a", "b"));
      const result = await adapter.measureTree(root, { budgetMs: 60_000, resume: state });
      expect(result!.done).toBe(true);
      expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null });
    });

    test("a folder above a waiting one moved out, with a link to it left in its place: the waiting one is unreadable, since no link is followed anywhere in a path", async () => {
      const { root, adapter, state } = await queued("moved-above");
      const aside = join(base, "moved-above-aside");
      renameSync(join(root, "a"), aside);
      symlinkSync(aside, join(root, "a"));
      const result = await adapter.measureTree(root, { budgetMs: 60_000, resume: state });
      expect(result!.done).toBe(true);
      expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
    });

    test("a root given through a link above it, the temp folder as /var spells it, measures as its real path does", async (ctx) => {
      // The temp folder is under /private, which / reaches through the links /var and /tmp.
      if (!base.startsWith("/private/")) ctx.skip();
      const spelled = base.slice("/private".length);
      expect(lstatSync(`/${spelled.split("/")[1]}`).isSymbolicLink()).toBe(true);
      const adapter = createDarwinAdapter({ home: home() });
      const real = finishWalk((await adapter.measureTree(tree, { budgetMs: 10_000 }))!.state);
      expect(real).toMatchObject({ unreadableDirs: 0, files: 7, dirs: 3 });
      expect(real.privateBytes).not.toBeNull();
      expect(finishWalk((await adapter.measureTree(join(spelled, "tree"), { budgetMs: 10_000 }))!.state)).toEqual(real);
    });

    /** A stored walk made to cost at least `cost` to carry, before any doubling, by hard-link rows for inodes its tree does not hold. */
    function padded(state: WalkState, cost: number): WalkState {
      const out = { ...state, multiLinks: [...state.multiLinks] };
      const plain = () => MEASURE_WALK_WEIGHT * (JSON.stringify(out).length + MEASURE_WALK_ROW_BYTES * out.multiLinks.length);
      // [4000000000,2,1,0] and a comma: 19 characters a row, and what a row is charged beyond them.
      const row = MEASURE_WALK_WEIGHT * (19 + MEASURE_WALK_ROW_BYTES);
      const missing = Math.ceil((cost - plain()) / row) + 1;
      for (let i = 0; i < missing; i += 1) out.multiLinks.push([4_000_000_000 + i, 2, 1, 0]);
      expect(plain()).toBeGreaterThanOrEqual(cost);
      expect(plain()).toBeLessThan(cost + 2 * row);
      return out;
    }

    /** An osascript that notes each spawn's mode and how many roots it was sent. */
    function counting(name: string) {
      const dir = mkdtempSync(join(base, `${name}-`));
      const dump = join(dir, "spawns");
      const wrapper = join(dir, "osascript");
      writeFileSync(wrapper, `#!/bin/sh\nprintf '%s %s\\n' "$6" "$(($# - 11))" >> ${JSON.stringify(dump)}\nexec ${OSASCRIPT} "$@"\n`);
      chmodSync(wrapper, 0o755);
      return { wrapper, spawns: () => (existsSync(dump) ? readFileSync(dump, "utf8").trim().split("\n") : []) };
    }

    /** A root holding one folder (`wide` unless named), whose listing decodes about 50 KB, stopped after the root's listing. */
    async function wideRoot(name: string, folder = "wide") {
      const root = join(base, name);
      mkdirSync(join(root, folder), { recursive: true });
      for (let i = 0; i < 150; i += 1) write(join(root, folder, `${String(i).padStart(4, "0")}-${"w".repeat(195)}`), 1);
      const stopped = await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 0 });
      expect(stopped!.state.stack).toEqual([folder]);
      return { root, state: JSON.parse(JSON.stringify(stopped!.state)) as WalkState };
    }

    test("the walk a spawn carries counts against what it may hold: a folder that fits a spawn alone waits when a big walk rides with it", async () => {
      const cap = 256 * 1024;
      const { root, state } = await wideRoot("carried");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap });
      const light = await adapter.measureTree(root, { budgetMs: 60_000, resume: state });
      expect(light!.done).toBe(true);
      expect(finishWalk(light!.state)).toMatchObject({ files: 150, unreadableDirs: 0 });
      const heavy = await adapter.measureTree(root, { budgetMs: 60_000, resume: padded(state, Math.floor(cap * 0.9)) });
      expect(heavy!.done).toBe(false);
      expect(heavy!.state.oversize).toEqual(["wide"]);
      expect(heavy!.state.files).toBe(0);
    });

    test("a carried walk at or over a spawn's cap is never sent: it is finished as not measured, without a spawn, and the roots after it go on", async () => {
      const cap = 64 * 1024;
      const { root, state } = await wideRoot("over-carried");
      const other = join(base, "over-carried-other");
      mkdirSync(other);
      write(join(other, "x"), 10);
      const { wrapper, spawns } = counting("over-carried");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap, osascript: wrapper });
      const big = padded(state, cap);
      const results = await adapter.measureMany([{ path: root, resume: big }, { path: other }], { budgetMs: 60_000 });
      expect(results).toHaveLength(2);
      expect(results![0]!.done).toBe(true);
      expect(results![0]!.state).toMatchObject({ stack: [], stackFacts: [], oversize: [], oversizeFacts: [], unreadable: 1 });
      expect(finishWalk(results![0]!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
      expect(finishWalk(results![1]!.state)).toMatchObject({ files: 1, unreadableDirs: 0 });
      expect(spawns()).toEqual(["list 1"]);
      // Its waiting folders count as unreadable whichever list they wait in.
      const waiting = { ...big, oversize: ["wide"], oversizeFacts: big.stackFacts, stack: [], stackFacts: [] };
      const alone = await adapter.measureMany([{ path: root, resume: waiting }], { budgetMs: 60_000 });
      expect(alone![0]).toMatchObject({ done: true, state: { unreadable: 1, oversize: [] } });
      expect(spawns()).toEqual(["list 1"]);
      // A stored walk of another version is not carried at all: the root starts over in a spawn.
      const stale = await adapter.measureMany([{ path: other, resume: { ...big, v: 4 } as unknown as WalkState }], { budgetMs: 60_000 });
      expect(finishWalk(stale![0]!.state)).toMatchObject({ files: 1, unreadableDirs: 0 });
      expect(spawns()).toEqual(["list 1", "list 1"]);
    });

    test("the folders a listing adds to the walk count against what its spawn may hold, so no walk grows past it: a folder adding more is not measured", async () => {
      const cap = 64 * 1024;
      // 150 folders whose paths run past 600 bytes: about 100 KB of walk from a listing that decodes about 16 KB.
      const root = join(base, "growth");
      const deep = join(root, "a".repeat(200), "b".repeat(200), "c".repeat(200), "wide");
      for (let i = 0; i < 150; i += 1) mkdirSync(join(deep, String(i).padStart(4, "0")), { recursive: true });
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap });
      let result = await adapter.measureTree(root, { budgetMs: 60_000 });
      let largest = JSON.stringify(result!.state).length;
      for (let call = 0; call < 8 && result !== null && !result.done; call += 1) {
        result = await adapter.measureTree(root, { budgetMs: 60_000, resume: result.state });
        largest = Math.max(largest, JSON.stringify(result!.state).length);
      }
      expect(result!.done).toBe(true);
      expect(MEASURE_WALK_WEIGHT * largest).toBeLessThan(cap);
      // The wide folder alone is unreadable; none of its folders was ever queued.
      expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, dirs: 4, privateBytes: null, git: null });
      // The same tree under the default cap is measured in full.
      const whole = await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 60_000 });
      expect(finishWalk(whole!.state)).toMatchObject({ unreadableDirs: 0, dirs: 154 });
    });

    // Path names a walk's JSON spells longer than their characters, or keeps in two bytes each: [what, the character, each chain folder's length, folders].
    for (const [index, [what, char, length, count]] of ([
      ["control characters", "\u0001", 200, 20],
      ["backslashes", "\\", 200, 25],
      ["characters outside Latin-1", "一", 80, 50],
      ["Latin-1 characters above U+007F", "é", 80, 50],
      ["C1 control characters", "\u0085", 80, 50],
    ] as const).entries()) {
      test(`U4d fix 2: folders under names of ${what} are charged as the walk's JSON holds them, so no walk grows past its spawn: a folder adding more is not measured`, async () => {
        const cap = 64 * 1024;
        const root = join(base, `growth-${index}`);
        const deep = join(root, char.repeat(length), char.repeat(length), char.repeat(length), "wide");
        for (let i = 0; i < count; i += 1) mkdirSync(join(deep, String(i).padStart(4, "0")), { recursive: true });
        const adapter = createDarwinAdapter({ home: home(), decodeCap: cap });
        let result = await adapter.measureTree(root, { budgetMs: 60_000 });
        let largest = carriedWalkCost(result!.state);
        for (let call = 0; call < 8 && result !== null && !result.done; call += 1) {
          result = await adapter.measureTree(root, { budgetMs: 60_000, resume: result.state });
          largest = Math.max(largest, carriedWalkCost(result!.state));
        }
        expect(result!.done).toBe(true);
        expect(largest).toBeLessThan(cap);
        // The wide folder alone is unreadable; none of its folders was ever queued.
        expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, dirs: 4, privateBytes: null, git: null });
        // The same tree under the default cap is measured in full.
        const whole = await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 60_000 });
        expect(finishWalk(whole!.state)).toMatchObject({ unreadableDirs: 0, dirs: 4 + count });
      });
    }

    test("U4d fix 2: one name above U+007F among a listing's folders doubles what all of them cost: a listing that fits without it is not measured with it", async () => {
      const cap = 64 * 1024;
      const measure = async (name: string, extra: string) => {
        const root = join(base, name);
        const deep = join(root, "a".repeat(200), "b".repeat(200), "c".repeat(200), "wide");
        for (let i = 0; i < 20; i += 1) mkdirSync(join(deep, String(i).padStart(4, "0")), { recursive: true });
        mkdirSync(join(deep, extra));
        const adapter = createDarwinAdapter({ home: home(), decodeCap: cap });
        let result = await adapter.measureTree(root, { budgetMs: 60_000 });
        for (let call = 0; call < 8 && result !== null && !result.done; call += 1) {
          expect(carriedWalkCost(result.state)).toBeLessThan(cap);
          result = await adapter.measureTree(root, { budgetMs: 60_000, resume: result.state });
        }
        expect(result!.done).toBe(true);
        return finishWalk(result!.state);
      };
      // 21 folders of about 650 characters of path each: about 41 KB of cost at one byte a character, about 82 KB at two.
      expect(await measure("mixed-ascii", "~")).toMatchObject({ unreadableDirs: 0, dirs: 25 });
      // The last character charged once is U+007F, and the first charged twice is U+0080.
      expect(await measure("mixed-del", "\u007f")).toMatchObject({ unreadableDirs: 0, dirs: 25 });
      for (const [name, extra] of [["mixed-c1", "\u0080"], ["mixed-latin", "é"], ["mixed-outside", "一"]] as const) {
        expect(await measure(name, extra), name).toMatchObject({ unreadableDirs: 1, dirs: 4, privateBytes: null, git: null });
      }
    });

    test("U4d fix 2: a walk holding a character above U+007F costs twice its length to carry: one that would fit by its length is finished without a spawn", async () => {
      const cap = 64 * 1024;
      const { wrapper, spawns } = counting("wide-carried");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap, osascript: wrapper });
      const stoppedAt = async (name: string, folder: string) => {
        const root = join(base, name);
        mkdirSync(join(root, folder), { recursive: true });
        write(join(root, folder, "x"), 10);
        const stopped = await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 0 });
        expect(stopped!.state.stack).toEqual([folder]);
        // By its length alone this walk costs six tenths of the cap.
        return { root, big: padded(JSON.parse(JSON.stringify(stopped!.state)) as WalkState, Math.floor(cap * 0.6)) };
      };
      for (const [name, folder] of [["wide-carried-cjk", "一"], ["wide-carried-latin", "é"], ["wide-carried-c1", "\u0080"]] as const) {
        const outside = await stoppedAt(name, folder);
        expect(carriedWalkCost(outside.big), name).toBeGreaterThanOrEqual(cap);
        const refused = await adapter.measureTree(outside.root, { budgetMs: 60_000, resume: outside.big });
        expect(refused, name).toMatchObject({ done: true, state: { unreadable: 1, stack: [], files: 0 } });
      }
      expect(spawns()).toEqual([]);
      // A walk as long whose names stop at U+007F is sent, and measured.
      const latin = await stoppedAt("wide-carried-ascii", "\u007f");
      expect(carriedWalkCost(latin.big)).toBeLessThan(cap);
      const sent = await adapter.measureTree(latin.root, { budgetMs: 60_000, resume: latin.big });
      expect(sent).toMatchObject({ done: true, state: { unreadable: 0, files: 1 } });
      expect(spawns()).toEqual(["list 1"]);
    });

    test("U4d fix 2: the spawn charges itself the same way for a walk it is sent: one holding a character outside Latin-1 leaves less room to list", async () => {
      const cap = 256 * 1024;
      const { root, state } = await wideRoot("wide-sent", "宽");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap });
      // Three tenths of the cap by length, six by cost: the folder's 50 KB still fit.
      const light = await adapter.measureTree(root, { budgetMs: 60_000, resume: padded(state, Math.floor(cap * 0.3)) });
      expect(light!.done).toBe(true);
      expect(finishWalk(light!.state)).toMatchObject({ files: 150, unreadableDirs: 0 });
      // Forty-five hundredths by length, nine tenths by cost: sent, and the folder waits.
      const heavy = await adapter.measureTree(root, { budgetMs: 60_000, resume: padded(state, Math.floor(cap * 0.45)) });
      expect(heavy!.done).toBe(false);
      expect(heavy!.state.oversize).toEqual(["宽"]);
      expect(heavy!.state.files).toBe(0);
    });

    test("U4d fix 2: a hard-linked file is charged the row it may start, so a folder of them that outgrows its spawn is not measured where as many plain files are", async () => {
      // 800 short-named files cost about 95 KB to list, and 800 rows about 77 KB more.
      const cap = 120_000;
      const plain = join(base, "rows-plain");
      const linked = join(base, "rows-linked");
      const elsewhere = join(base, "rows-elsewhere");
      for (const dir of [join(plain, "links"), join(linked, "links"), elsewhere]) mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 800; i += 1) {
        const name = `f${String(i).padStart(4, "0")}`;
        write(join(plain, "links", name), 100);
        linkSync(write(join(linked, "links", name), 100), join(elsewhere, name));
      }
      const measure = async (root: string, decodeCap: number) => {
        const adapter = createDarwinAdapter({ home: home(), decodeCap });
        let result = await adapter.measureTree(root, { budgetMs: 60_000 });
        for (let call = 0; call < 8 && result !== null && !result.done; call += 1) {
          expect(carriedWalkCost(result.state)).toBeLessThan(decodeCap);
          result = await adapter.measureTree(root, { budgetMs: 60_000, resume: result.state });
        }
        expect(result!.done).toBe(true);
        return finishWalk(result!.state);
      };
      expect(await measure(plain, cap)).toMatchObject({ files: 800, unreadableDirs: 0, sharedHardLinks: 0 });
      expect(await measure(linked, cap)).toMatchObject({ files: 0, unreadableDirs: 1, privateBytes: null });
      // Under the default cap the rows fit: every file is there, shared, and frees nothing.
      expect(await measure(linked, MEASURE_SPAWN_DECODE_BYTES)).toMatchObject({ files: 800, unreadableDirs: 0, sharedHardLinks: 800, privateBytes: 0 });
    });

    test("U4d fix 2: files whose every link is inside the tree are counted once as their last link is seen, to the same totals whole and resumed, and leave no row", async () => {
      const root = join(base, "fold");
      const outsideDir = join(base, "fold-outside");
      for (const dir of [join(root, "d0"), join(root, "d1", "deep"), outsideDir]) mkdirSync(dir, { recursive: true });
      let expected = 0;
      for (let i = 0; i < 60; i += 1) {
        const first = write(join(root, "d0", `a${i}`), 5_000 + i);
        linkSync(first, join(root, "d1", `b${i}`));
        // Every third file has a third link, deeper.
        if (i % 3 === 0) linkSync(first, join(root, "d1", "deep", `c${i}`));
        expected += allocated(first);
      }
      linkSync(write(join(root, "d0", "shared"), 7_000), join(outsideDir, "shared"));
      const adapter = createDarwinAdapter({ home: home() });
      const whole = await adapter.measureTree(root, { budgetMs: 60_000 });
      expect(whole!.done).toBe(true);
      expect(whole!.state.multiLinks).toHaveLength(1);
      const measure = finishWalk(whole!.state);
      expect(measure).toMatchObject({ files: 141, dirs: 3, privateBytes: expected, sharedHardLinks: 1, unreadableDirs: 0 });
      // One folder a call, each state stored and read back.
      let state: WalkState | null = null;
      let most = 0;
      for (let call = 0; call < 10; call += 1) {
        const result: WalkResult | null = await adapter.measureTree(root, { budgetMs: 0, resume: state });
        state = JSON.parse(JSON.stringify(result!.state)) as WalkState;
        most = Math.max(most, state.multiLinks.length);
        if (result!.done) break;
      }
      expect(most).toBeGreaterThanOrEqual(20);
      expect(state!.multiLinks).toHaveLength(1);
      expect(finishWalk(state!)).toEqual(measure);
    });

    test("U4d fix 2: a stored walk of this version whose facts do not line up with its folders starts over from the root's own facts, in a spawn, whatever it would cost to carry", async () => {
      const { root, state } = await queued("malformed");
      const fresh = finishWalk((await createDarwinAdapter({ home: home() }).measureTree(root, { budgetMs: 60_000 }))!.state);
      expect(fresh).toMatchObject({ unreadableDirs: 0, mounts: 0, files: 1, dirs: 2, git: { atRoot: false, below: 0, bare: 0 } });
      expect(fresh.privateBytes).not.toBeNull();
      const cap = 64 * 1024;
      const { wrapper, spawns } = counting("malformed");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap, osascript: wrapper });
      const broken = [
        { ...state, stackFacts: [] },
        { ...state, stackFacts: [...state.stackFacts, [null, null, null]] },
        { ...state, oversizeFacts: [[null, null, null]] },
        // One that would wait for a spawn of its own, and one too big to carry, were they resumed.
        { ...state, oversize: ["a/b"], oversizeFacts: [] },
        { ...padded(state, cap), stackFacts: [] },
      ];
      for (const [index, resume] of broken.entries()) {
        const result = await adapter.measureTree(root, { budgetMs: 60_000, resume: JSON.parse(JSON.stringify(resume)) as WalkState });
        expect(result!.done, String(index)).toBe(true);
        expect(finishWalk(result!.state), String(index)).toEqual(fresh);
      }
      expect(spawns()).toEqual(broken.map(() => "list 1"));
    });

    test("one spawn carries walks only while together they stay under half its cap; the first always goes", async () => {
      const cap = 256 * 1024;
      const roots = await Promise.all(["batch-a", "batch-b", "batch-c"].map((name) => wideRoot(name)));
      const { wrapper, spawns } = counting("batch");
      const adapter = createDarwinAdapter({ home: home(), decodeCap: cap, osascript: wrapper });
      const fifth = roots.map(({ root, state }) => ({ path: root, resume: padded(state, Math.floor(cap / 5)) }));
      const two = await adapter.measureMany(fifth, { budgetMs: 60_000 });
      expect(two).toHaveLength(2);
      const most = roots.map(({ root, state }) => ({ path: root, resume: padded(state, Math.floor(cap * 0.6)) }));
      const one = await adapter.measureMany(most, { budgetMs: 60_000 });
      expect(one).toHaveLength(1);
      expect(spawns()).toEqual(["list 2", "list 1"]);
    });
  });
});

describe("darwin adapter, without a filesystem", () => {
  const home = "/Users/fixture";

  test("knows what iCloud and other sync clients carry, and says unknown when it cannot tell", async () => {
    const calls: string[] = [];
    const flags: Record<string, boolean | null> = { FXICloudDriveDesktop: true, FXICloudDriveDocuments: null };
    const adapter = createDarwinAdapter({
      home,
      readFinderFlag: (key) => {
        calls.push(key);
        return flags[key] ?? null;
      },
    });
    expect(await adapter.syncState(`${home}/Library/Mobile Documents/com~apple~CloudDocs/x`)).toEqual({ synced: true });
    expect(await adapter.syncState(`${home}/Library/CloudStorage/Dropbox/x`)).toEqual({ synced: true });
    // Re-check of 362068bc, N1: compared with the one fold, so a long s or a sharp s names the same folder.
    expect(await adapter.syncState(`${home}/Library/Mobile Document\u017f/com~apple~CloudDocs/x`)).toEqual({ synced: true });
    expect(await adapter.syncState(`${home}/Library/CLOUDSTORAGE/Dropbox/x`)).toEqual({ synced: true });
    expect(await adapter.syncState(`${home}/Desktop/repo/node_modules`)).toEqual({ synced: true });
    expect(await adapter.syncState(`${home}/Desktop/other`)).toEqual({ synced: true });
    expect(await adapter.syncState(`${home}/Documents/repo`)).toEqual({ synced: null });
    expect(await adapter.syncState(`${home}/dev/repo`)).toEqual({ synced: false });
    expect(await adapter.syncState(`${home}/Desktopper/repo`)).toEqual({ synced: false });
    // Finder's preferences are read once per adapter.
    expect(calls).toEqual(["FXICloudDriveDesktop", "FXICloudDriveDocuments"]);
  });

  test("F4: syncState recognizes synced folders under real home when adapter home is a symlink", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "seorak-darwin-sync-")));
    try {
      const realHome = join(dir, "real-home");
      const homeLink = join(dir, "home-link");
      mkdirSync(join(realHome, "Library", "CloudStorage", "Dropbox"), { recursive: true });
      mkdirSync(join(realHome, "Library", "Mobile Documents", "com~apple~CloudDocs"), { recursive: true });
      symlinkSync(realHome, homeLink);
      const adapter = createDarwinAdapter({ home: homeLink, readFinderFlag: () => true });
      expect(await adapter.syncState(join(realHome, "Library", "CloudStorage", "Dropbox", "x"))).toEqual({ synced: true });
      expect(await adapter.syncState(join(realHome, "Library", "Mobile Documents", "com~apple~CloudDocs", "x"))).toEqual({ synced: true });
      expect(await adapter.syncState(join(realHome, "Desktop", "repo"))).toEqual({ synced: true });
      expect(await adapter.syncState(join(realHome, "dev", "repo"))).toEqual({ synced: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!existsSync("/usr/bin/true"))("U-B1 part 2: the snapshot's one table read is handed the caller's session hosts question", async () => {
    const hosts = () => new Set<number>([100]);
    const calls: unknown[][] = [];
    const uid = process.getuid?.() ?? -1;
    const adapter = createDarwinAdapter({
      home,
      // A stand-in for lsof that lists nothing: no process is read for open files.
      lsof: "/usr/bin/true",
      readTable: async (...args) => {
        calls.push(args);
        return [{ pid: 100, ppid: 1, uid, startedAtMs: 5, command: "node", rssBytes: 10, shell: false, stdioMcpServer: false }];
      },
    });
    expect((await adapter.processSnapshot({ timeoutMs: 1_000, sessionHosts: hosts }))!.processes.map((row) => row.pid)).toEqual([100]);
    await adapter.processSnapshot({ timeoutMs: 1_000 });
    expect(calls.map((call) => call[3])).toEqual([hosts, undefined]);
  });

  test("a Finder flag that throws is unknown, never false", async () => {
    const adapter = createDarwinAdapter({
      home,
      readFinderFlag: () => {
        throw new Error("unreadable");
      },
    });
    expect(await adapter.syncState(`${home}/Documents/repo`)).toEqual({ synced: null });
  });

  test("names the folders whose reading could raise a privacy prompt", () => {
    const adapter = createDarwinAdapter({ home });
    for (const path of [
      `${home}/Desktop`,
      `${home}/Documents/repo/node_modules`,
      `${home}/Downloads/x`,
      `${home}/Library/Mobile Documents/x`,
      `${home}/Library/Mail/V10`,
      `${home}/.Trash/x`,
      `${home}/Library/Containers/com.example.app/Data`,
      `${home}/Library/Group Containers/group.x`,
      `${home}/Library/Keychains/login.keychain-db`,
      `${home}/Library/Accounts`,
      `${home}/Library/Cookies`,
      `${home}/Library/IdentityServices`,
      `${home}/Library/Reminders`,
      `${home}/Library/HomeKit`,
      `${home}/Library/Suggestions`,
      `${home}/Library/Biome/streams`,
      `${home}/Library/Metadata/CoreSpotlight`,
      `${home}/Library/Application Support/AddressBook`,
      `${home}/Library/Application Support/MobileSync/Backup`,
      `${home}/Library/Application Support/CallHistoryDB`,
      `${home}/Library/Application Support/Knowledge`,
      `${home}/Library/Application Support/com.apple.TCC`,
      "/Volumes/External/repo",
    ]) {
      expect(adapter.isPrivacyProtected(path), path).toBe(true);
    }
    for (const path of [
      `${home}/dev/repo`,
      `${home}/Library/Caches/pnpm`,
      `${home}/Library/Application Support/Cursor/CachedData`,
      `${home}/Documentsx`,
      "/private/var/folders/x",
    ]) {
      expect(adapter.isPrivacyProtected(path), path).toBe(false);
    }
  });

  test("U4d4: a record is read by its own type's layout, a value the volume did not mark valid is unknown, and a layout that does not end where the name begins is refused", () => {
    // The lister's decoder, run on records built by hand the way getattrlistbulk packs them.
    const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $: {} };
    runInNewContext(jxaMeasureScript(), scope);
    const entryAt = scope.entryAt as (raw: string, off: number) => unknown;
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n);
      return b;
    };
    const u64 = (n: number) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(n));
      return b;
    };
    const common = 0x1 | 0x2 | 0x8 | 0x400 | 0x800 | 0x8000 | 0x20000 | 0x40000 | 0x2000000;
    // A folder packs its entry count and mount status and no file attributes; a file packs links and sizes and no folder attributes.
    const groups = {
      folder: [u32(3), u32(0)],
      mounted: [u32(3), u32(1)],
      file: [u32(2), u64(100), u64(4096)],
      both: [u32(3), u32(0), u32(2), u64(100), u64(4096)],
      // As this adapter read a folder before it asked for the mount status.
      countOnly: [u32(3)],
    };
    function record(
      type: 1 | 2,
      layout: keyof typeof groups,
      valid: { device: boolean; count: boolean; mount: boolean; changed?: boolean; owner?: boolean; access?: boolean } = { device: true, count: true, mount: true },
      name = Buffer.from("child\0", "utf8"),
      nameLength = name.length,
    ): string {
      // Device, type, modification time, status change time, owner, access mask, flags, file id.
      const fixed = Buffer.concat([u32(7), u32(type), u64(1_700_000_000), u64(5_000_000), u64(1_700_000_100), u64(7_000_000), u32(501), u32(0o1775), u32(0), u64(42), ...groups[layout], u64(512), u64(9)]);
      const given = common & ~(valid.device ? 0 : 0x2) & ~(valid.changed === false ? 0x800 : 0) & ~(valid.owner === false ? 0x8000 : 0) & ~(valid.access === false ? 0x20000 : 0);
      const returned = Buffer.concat([u32(given), u32(0), u32((valid.count ? 0x2 : 0) | (valid.mount ? 0x4 : 0)), u32(0x7), u32(0x108)]);
      const body = Buffer.concat([returned, u32(8 + fixed.length), u32(nameLength), fixed, name]);
      return Buffer.concat([u32(4 + body.length), body]).toString("latin1");
    }
    const read = (raw: string) => JSON.parse(JSON.stringify(entryAt(raw, 0))) as unknown;
    const shared = { name: "child", inode: 42, privateBytes: 512, mtimeMs: 1_700_000_000_005, ctimeMs: 1_700_000_100_007, uid: 501, mode: 0o1775, dataless: false, cloneId: 9 };

    expect(read(record(2, "folder"))).toEqual({ ...shared, type: "dir", links: 1, size: 0, allocated: 0, device: 7, entryCount: 3, mountPoint: false });
    expect(read(record(1, "file"))).toEqual({ ...shared, type: "file", links: 2, size: 100, allocated: 4096, device: 7, entryCount: null, mountPoint: null });
    // A slot the volume packed but did not mark valid holds no answer.
    expect(read(record(2, "folder", { device: false, count: true, mount: true }))).toMatchObject({ device: null, entryCount: 3 });
    expect(read(record(2, "folder", { device: true, count: false, mount: true }))).toMatchObject({ device: 7, entryCount: null });
    // U6b3a B1: the status change time, owner and access mask, each unknown when not marked given.
    for (const [missing, field] of [["changed", "ctimeMs"], ["owner", "uid"], ["access", "mode"]] as const) {
      const entry = read(record(2, "folder", { device: true, count: true, mount: true, [missing]: false })) as Record<string, unknown>;
      expect(entry[field], missing).toBeNull();
      expect(Object.keys(entry).filter((key) => entry[key] === null && key !== "mountPoint"), missing).toEqual([field]);
    }
    // U4d fix: a folder's mount status, and none when its volume does not say.
    expect(read(record(2, "mounted"))).toMatchObject({ type: "dir", entryCount: 3, mountPoint: true });
    expect(read(record(2, "mounted", { device: true, count: true, mount: false }))).toMatchObject({ type: "dir", mountPoint: null });
    expect(entryAt(record(2, "countOnly"), 0)).toBeNull();
    // A record laid out other than its type says: nothing in it is trusted, and its folder is unreadable.
    expect(entryAt(record(2, "both"), 0)).toBeNull();
    expect(entryAt(record(1, "folder"), 0)).toBeNull();
    // U4d fix: a name runs past its record, or is empty: nothing in the record is trusted.
    const named = (raw: string) => (entryAt(raw, 0) as { name: string } | null)?.name ?? null;
    expect(named(record(2, "folder", undefined, Buffer.from("x\0", "utf8")))).toBe("x");
    expect(entryAt(record(2, "folder", undefined, Buffer.from("child\0", "utf8"), 7), 0)).toBeNull();
    expect(entryAt(record(2, "folder", undefined, Buffer.from("child\0", "utf8"), 0x7fffffff), 0)).toBeNull();
    expect(entryAt(record(1, "file", undefined, Buffer.from("\0\0\0\0", "utf8"), 1), 0)).toBeNull();
    expect(entryAt(record(1, "file", undefined, Buffer.from("\0\0\0\0", "utf8"), 0), 0)).toBeNull();
    // A record that holds its name with room to spare is read; the room is padding.
    expect(named(record(1, "file", undefined, Buffer.from("child\0\0\0", "utf8"), 6))).toBe("child");
  });

  test("U4d fix: a folder is the one wanted only when its volume gave both its device and its file id, and both match", () => {
    const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined } };
    runInNewContext(jxaMeasureScript(), scope);
    let rc = 0;
    let raw = "";
    scope.$ = {
      fgetattrlist: () => rc,
      NSMakeRange: () => null,
      NSString: { alloc: { initWithDataEncoding: () => ({ js: raw }) } },
    };
    scope.IDAL = { mutableBytes: null };
    scope.IDBUF = { mutableBytes: null, subdataWithRange: () => null };
    const sameFolder = scope.sameFolder as (fd: number, want: { device: number; inode: number }) => boolean;
    const u32 = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeUInt32LE(n >>> 0);
      return b;
    };
    const u64 = (n: number) => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(n));
      return b;
    };
    // Length, returned set (common, volume, folder, file, fork), device, file id.
    const answer = (returned: number, device: number, inode: number) =>
      Buffer.concat([u32(36), u32(returned), u32(0), u32(0), u32(0), u32(0), u32(device), u64(inode)]).toString("latin1");
    const both = 0x80000000 | 0x2 | 0x2000000;
    const want = { device: 7, inode: 4_294_967_301 };
    raw = answer(both, 7, 4_294_967_301);
    expect(sameFolder(3, want)).toBe(true);
    expect(sameFolder(3, { device: 8, inode: want.inode })).toBe(false);
    expect(sameFolder(3, { device: 7, inode: 5 })).toBe(false);
    // A value the volume did not mark given is no answer.
    raw = answer(both & ~0x2, 7, 4_294_967_301);
    expect(sameFolder(3, want)).toBe(false);
    raw = answer(both & ~0x2000000, 7, 4_294_967_301);
    expect(sameFolder(3, want)).toBe(false);
    // A call that fails, or an answer cut short, is no answer.
    raw = answer(both, 7, 4_294_967_301);
    rc = -1;
    expect(sameFolder(3, want)).toBe(false);
    rc = 0;
    raw = raw.slice(0, 30);
    expect(sameFolder(3, want)).toBe(false);
  });

  test("U4d fix: a root at a mount point, or whose volume does not say, lists nothing, and every listing asks for the folder it expects", () => {
    const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $: {} };
    runInNewContext(jxaMeasureScript(), scope);
    const listed: unknown[] = [];
    const folder = (name: string, inode: number, mountPoint: boolean | null) => ({
      name, type: "dir", inode, links: 1, size: 0, allocated: 0, privateBytes: null, mtimeMs: 1, dataless: false, cloneId: null, device: 5, entryCount: 1, mountPoint,
    });
    let self: unknown = null;
    scope.statRoot = () => self;
    scope.listDir = (path: string, want: unknown) => {
      listed.push(JSON.parse(JSON.stringify([path, want])));
      return path === "/r" ? [{ ...folder("sub", 78, false), entryCount: 0 }] : [];
    };
    const measureOne = scope.measureOne as (root: string, resume: unknown, deadline: number, deny: string[], credential: unknown, oversize: boolean) => WalkResult | null;
    const measure = () => JSON.parse(JSON.stringify(measureOne("/r", null, Date.now() + 10_000, [], null, false))) as WalkResult;
    for (const mountPoint of [true, null]) {
      self = folder("r", 77, mountPoint);
      listed.length = 0;
      const result = measure();
      expect(listed, String(mountPoint)).toEqual([]);
      expect(finishWalk(result.state)).toMatchObject({ mounts: 1, dirs: 0, privateBytes: null, git: null });
    }
    self = folder("r", 77, false);
    listed.length = 0;
    const result = measure();
    expect(listed).toEqual([["/r", { device: 5, inode: 77 }], ["/r/sub", { device: 5, inode: 78 }]]);
    expect(finishWalk(result.state)).toMatchObject({ mounts: 0, dirs: 1, unreadableDirs: 0 });
    // A file is no folder, so no mount point, whatever its volume says: it is measured as itself.
    self = { ...folder("r", 77, null), type: "file", entryCount: null, size: 10, allocated: 4096, privateBytes: 4096 };
    expect(finishWalk(measure().state)).toMatchObject({ mounts: 0, files: 1, privateBytes: 4096 });
  });

  test("a spawn asks its kernel once whether it refuses a link in a path, and lists no folder when it does not", () => {
    // Folder, no link anywhere in the path, close on exec.
    const FLAGS = 0x100000 | 0x20000000 | 0x1000000;
    const spawn = (refuses: boolean) => {
      const opened: Array<[string, number]> = [];
      const closed: number[] = [];
      const data = { mutableBytes: null };
      const $ = Object.assign(() => ({ dataUsingEncoding: () => null }), {
        NSMutableData: { dataWithData: () => data, dataWithLength: () => data },
        // /var is a link: a kernel that knows the flag refuses it, and one that ignores the flag opens it.
        open: (path: string, flags: number) => {
          opened.push([path, flags]);
          return path === "/var" ? (refuses ? -1 : 9) : 4;
        },
        close: (fd: number) => {
          closed.push(fd);
          return 0;
        },
        getattrlistbulk: () => 0,
      });
      const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $ };
      runInNewContext(jxaMeasureScript(), scope);
      // An empty folder whose volume gave no file id, so the listing asks for no identity.
      scope.statRoot = () => ({ name: "r", type: "dir", inode: null, links: 1, size: 0, allocated: 0, privateBytes: null, mtimeMs: 1, dataless: false, cloneId: null, device: 5, entryCount: 0, mountPoint: false });
      const measureOne = scope.measureOne as (root: string, resume: unknown, deadline: number, deny: string[], credential: unknown, oversize: boolean) => WalkResult | null;
      const measures = ["/r", "/s"].map((root) => finishWalk((JSON.parse(JSON.stringify(measureOne(root, null, Date.now() + 10_000, [], null, false))) as WalkResult).state));
      return { opened, closed, measures };
    };
    const sound = spawn(true);
    expect(sound.opened).toEqual([["/var", FLAGS], ["/r", FLAGS], ["/s", FLAGS]]);
    expect(sound.closed).toEqual([4, 4]);
    for (const measure of sound.measures) expect(measure).toMatchObject({ unreadableDirs: 0, files: 0, privateBytes: 0 });
    // A kernel that ignores the flag would follow links: asked once, its descriptor closed, and no folder opened.
    const blind = spawn(false);
    expect(blind.opened).toEqual([["/var", FLAGS]]);
    expect(blind.closed).toEqual([9]);
    for (const measure of blind.measures) expect(measure).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
  });

  test("a listing is dropped on the first window that passes the cost cap, decoding nothing in it and asking the kernel for no more", () => {
    // One record as getattrlistbulk writes it for a file: the layout entryAt reads (returned set, name reference,
    // device, type, two times, owner, mode, flags, file id, links, sizes, private size, clone id), its name last.
    const le = (value: number, bytes: number) => {
      let out = "";
      for (let i = 0, n = value; i < bytes; i += 1, n = Math.floor(n / 256)) out += String.fromCharCode(n % 256);
      return out;
    };
    const record = (name: string, inode: number): string => {
      const named = `${name}\0`;
      const body = [
        le(0x80000000 | 0x1 | 0x2 | 0x8 | 0x400 | 0x800 | 0x8000 | 0x20000 | 0x40000 | 0x2000000, 4), le(0, 4), le(0, 4), le(0x1 | 0x2 | 0x4, 4), le(0, 4),
        // The name's reference: from itself to the name, past the 96 bytes after it, and its length with the terminator.
        le(104, 4), le(named.length, 4),
        le(5, 4), le(1, 4), le(1, 8), le(0, 8), le(1, 8), le(0, 8), le(501, 4), le(0o644, 4), le(0, 4), le(inode, 8),
        le(1, 4), le(0, 8), le(0, 8), le(0, 8), le(0, 8),
        named,
      ].join("");
      const length = Math.ceil((4 + body.length) / 4) * 4;
      return le(length, 4) + body + "\0".repeat(length - 4 - body.length);
    };
    // Three windows of ten files each; the kernel then says the folder is done.
    const windows = [0, 1, 2].map((w) => Array.from({ length: 10 }, (_, i) => record(`f${w}${i}`, 100 + w * 10 + i)).join(""));
    const list = (costCap: number) => {
      let written = "";
      const asked = { windows: 0, decoded: 0, costs: [] as number[] };
      const data = { mutableBytes: null, subdataWithRange: (range: { length: number }) => range };
      const $ = Object.assign(() => ({ dataUsingEncoding: () => null }), {
        NSMutableData: { dataWithData: () => data, dataWithLength: () => data },
        NSMakeRange: (location: number, length: number) => ({ location, length }),
        NSString: { alloc: { initWithDataEncoding: (range: { length: number }) => ({ js: written.slice(0, range.length) }) } },
        // /var is a link, which this kernel refuses; every folder opens.
        open: (path: string) => (path === "/var" ? -1 : 4),
        close: () => 0,
        getattrlistbulk: () => {
          asked.costs.push(scope.COST as number);
          written = windows[asked.windows] ?? "";
          asked.windows += 1;
          return written.length === 0 ? 0 : 10;
        },
      });
      const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $ };
      runInNewContext(jxaMeasureScript(), scope);
      const entryAt = scope.entryAt as (raw: string, off: number) => unknown;
      scope.entryAt = (raw: string, off: number) => {
        asked.decoded += 1;
        return entryAt(raw, off);
      };
      scope.COST_CAP = costCap;
      const listed = (scope.listDir as (path: string, want: unknown) => unknown)("/r", null);
      return { listed, ...asked };
    };
    // Under no cap: every window is decoded, and the kernel is asked until it says done.
    const whole = list(Number.POSITIVE_INFINITY);
    expect(whole).toMatchObject({ windows: 4, decoded: 30 });
    expect((whole.listed as unknown[]).length).toBe(30);
    // What the decoding had cost after the first window, and after the second.
    const [, afterFirst, afterSecond] = whole.costs as [number, number, number];
    expect(afterFirst).toBeGreaterThan(0);
    expect(afterSecond).toBeGreaterThan(afterFirst);
    // The first window past the cap is dropped before any of its entries is decoded, and the kernel is asked no more.
    expect(list(afterFirst - 1)).toMatchObject({ listed: "oversize", windows: 1, decoded: 0 });
    // A cost at the cap is not past it: the first window is kept, and the second, past it, is dropped the same way.
    expect(list(afterFirst)).toMatchObject({ listed: "oversize", windows: 2, decoded: 10 });
    expect(list(Math.floor((afterFirst + afterSecond) / 2))).toMatchObject({ listed: "oversize", windows: 2, decoded: 10 });
  });

  /** The fold's copies, one a step, at their own lengths, and the pieces split at a sharp s left after lower case. */
  const foldCopies = (s: string): number => {
    const a = s.normalize("NFC");
    const b = a.toUpperCase();
    const c = b.toLowerCase();
    const d = c.split("\u00df").join("ss");
    return a.length + b.length + c.length + (d.length > c.length ? c.length : 0) + d.length + d.normalize("NFC").length;
  };

  /** The measure script in a scope of its own, its lister and the root's facts stood in for. */
  function scripted(tree: Record<string, unknown[]>) {
    const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $: {} };
    runInNewContext(jxaMeasureScript(), scope);
    const listed: unknown[] = [];
    scope.statRoot = () => entry("r", { inode: 77, entryCount: null });
    scope.listDir = (path: string, want: unknown) => {
      listed.push(JSON.parse(JSON.stringify([path, want])));
      return tree[path] ?? [];
    };
    const measureOne = scope.measureOne as (root: string, resume: unknown, deadline: number, deny: string[], credential: unknown, oversize: boolean) => WalkResult | null;
    return { scope, listed, measureOne };
  }
  const entry = (name: string, over: Record<string, unknown> = {}) => ({
    name, type: "dir", inode: 78, links: 1, size: 0, allocated: 0, privateBytes: null, mtimeMs: 1, dataless: false, cloneId: null, device: 5, entryCount: 0, mountPoint: false, ...over,
  });

  test("re-check of 362068bc, N1: the walk's deny list folds as every matching site does, in Node and in osascript's JavaScriptCore", () => {
    const { scope } = scripted({});
    const fold = scope.fold as (path: string) => string;
    for (const [a, b] of AUDIT_U6B3B_FOLD_PAIRS) {
      expect(fold(`/p/${a}`), `${a} ~ ${b}`).toBe(fold(`/p/${b}`));
      expect(fold(`/p/${a}`), a).toBe(folded(`/p/${a}`));
    }
    if (process.platform !== "darwin") return;
    const source = jxaMeasureScript().match(/^function fold\(p\) \{.*\}$/m)![0];
    const script = `${source}\nJSON.stringify(${JSON.stringify(AUDIT_U6B3B_FOLD_PAIRS)}.map(function (pair) { return [fold('/p/' + pair[0]), fold('/p/' + pair[1])]; }))`;
    const answers = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 60_000 })) as Array<[string, string]>;
    answers.forEach(([a, b], index) => {
      const [first] = AUDIT_U6B3B_FOLD_PAIRS[index]!;
      expect(a, first).toBe(b);
      expect(a, first).toBe(folded(`/p/${first}`));
    });
  });

  test("re-check of 344c033c, B3: the walk's deny list takes the capital sharp s to ss, as folded does, in Node and in osascript's JavaScriptCore", () => {
    const { scope } = scripted({});
    const fold = scope.fold as (path: string) => string;
    for (const [a, b] of AUDIT_344C033C_B3_PAIRS) {
      expect(fold(`/p/${a}`), `${a} ~ ${b}`).toBe(fold(`/p/${b}`));
      expect(fold(`/p/${a}`), a).toBe(folded(`/p/${a}`));
    }
    if (process.platform !== "darwin") return;
    const source = jxaMeasureScript().match(/^function fold\(p\) \{.*\}$/m)![0];
    const script = `${source}\nJSON.stringify(${JSON.stringify(AUDIT_344C033C_B3_PAIRS)}.map(function (pair) { return [fold('/p/' + pair[0]), fold('/p/' + pair[1])]; }))`;
    const answers = JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 60_000 })) as Array<[string, string]>;
    answers.forEach(([a, b], index) => {
      const [first] = AUDIT_344C033C_B3_PAIRS[index]!;
      expect(a, first).toBe(b);
      expect(a, first).toBe(folded(`/p/${first}`));
    });
  });

  test("re-check of 344c033c, B3: the walk's fold and folded agree on every code point, alone and in nine contexts, in Node and in osascript's JavaScriptCore", { timeout: 300_000 }, () => {
    // folded drops a trailing slash; the walk folds paths that never end in one.
    const strip = (s: string) => (s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s);
    const foldReport = new Function(`${FOLD_REPORT_SOURCE}\nreturn foldReport;`)() as (fold: (path: string) => string) => string;
    const { scope } = scripted({});
    const inNode = compareFoldReport(foldReport(scope.fold as (path: string) => string), foldedUnremembered, strip);
    expect(inNode.strings).toBe(10 * 0x110000 + 7);
    expect(inNode.differ).toEqual([]);
    if (process.platform !== "darwin") return;
    const source = jxaMeasureScript().match(/^function fold\(p\) \{.*\}$/m)![0];
    const report = execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", `${source}\n${FOLD_REPORT_SOURCE}\nfoldReport(fold)`], { encoding: "utf8", timeout: 240_000 });
    const inJavaScriptCore = compareFoldReport(report, foldedUnremembered, strip);
    expect(inJavaScriptCore.strings).toBe(10 * 0x110000 + 7);
    expect(inJavaScriptCore.differ).toEqual([]);
  });

  test("re-check of 362068bc, N1: a walk keeps out of a deny root in any spelling the fold joins, and folds paths only in a walk a deny root lies in or holds, each fold charged", () => {
    const tree = { "/r": [entry("Me\u00dfages", { inode: 80 }), entry("a", { inode: 81 })], "/r/a": [entry("b", { inode: 82 })] };
    const walk = (deny: string[]) => {
      const { scope, listed, measureOne } = scripted(tree);
      const real = scope.fold as (path: string) => string;
      const folds: string[] = [];
      scope.fold = (path: string) => (folds.push(path), real(path));
      const result = measureOne("/r", null, Date.now() + 10_000, deny, null, false)!;
      return { listed: listed.map((call) => (call as [string])[0]).sort(), folds, cost: scope.COST as number, measure: finishWalk(result.state) };
    };
    // Each fold is charged the copies it makes at their own lengths, twice: the walk's fold and the charge's own measure.
    const charge = (paths: string[]) => paths.reduce((sum, path) => sum + 2 * foldCopies(path) * (/[^\u0000-\u007f]/.test(path) ? 2 : 1), 0);
    const none = walk([]);
    expect(none.folds).toEqual([]);
    expect(none.listed).toEqual(["/r", "/r/Me\u00dfages", "/r/a", "/r/a/b"]);
    // A deny root elsewhere: the root is folded once, to see that, and nothing below it.
    const far = walk([folded("/elsewhere/Library/Messages")]);
    expect(far.folds).toEqual(["/r"]);
    expect(far.listed).toEqual(none.listed);
    expect(far.cost - none.cost).toBe(charge(["/r"]));
    // A deny root inside the walk, spelled MESSAGES: the folder spelled Me\u00dfages is never listed, and every folder is folded.
    const near = walk([folded("/r/MESSAGES")]);
    expect(near.listed).toEqual(["/r", "/r/a", "/r/a/b"]);
    expect(near.measure).toMatchObject({ unreadableDirs: 1, privateBytes: null });
    expect([...near.folds].sort()).toEqual(["/r", "/r", "/r/Me\u00dfages", "/r/a", "/r/a/b"]);
    expect(near.cost - none.cost).toBe(charge(near.folds));
    // A deny root holding the walk: nothing is listed.
    const held = walk([folded("/R")]);
    expect(held.listed).toEqual([]);
  });

  test("re-check of b7316c93, finding 2: a fold is charged by the copies it makes, at their own lengths, which can pass what it folds", () => {
    const ADVERSARIAL = "\uFB2C\uFB2D\u1FB7\u1FC7";
    // NFC makes U+FB2C three units, kept through each case; U+1FB7 is three in upper and lower case and two after NFC.
    expect(foldCopies(ADVERSARIAL)).toBe(8 + 12 + 12 + 12 + 10);
    expect(foldCopies(ADVERSARIAL)).toBeGreaterThan(5 * ADVERSARIAL.length);
    expect(foldCopies("\u00e9abc")).toBe(5 * 4);
    // A capital sharp s is still one after lower case, so its pieces, split at it, are a copy too.
    expect(foldCopies("\u1E9Ea")).toBe(2 + 2 + 2 + 2 + 3 + 3);
    const costOf = (names: string[], deny: string[] = []) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
      measureOne("/r", null, Date.now() + 10_000, deny, null, false);
      return scope.COST as number;
    };
    const base = costOf([]);
    // A name above U+007F of four characters is folded twice to test it (.git, HEAD), of seven once (objects), and the charge measures it once more.
    expect(costOf([ADVERSARIAL]) - base).toBe(3 * foldCopies(ADVERSARIAL) * 2);
    expect(costOf(["\u00e9abc"]) - base).toBe(3 * 20 * 2);
    expect(costOf(["\u00e9abcdef"]) - base).toBe(2 * foldCopies("\u00e9abcdef") * 2);
    // Nothing else is folded to test it: an ASCII name of four, or a name above U+007F of another length.
    expect(costOf(["abcd", "abcdefg", "\u00e9abcd", "\uFB2C\uFB2D\u1FB7"]) - base).toBe(0);
    // The spawn's engine makes the same copies, at the same lengths.
    if (process.platform !== "darwin") return;
    const source = jxaMeasureScript().match(/^function foldCopies\(s\) \{.*\}$/m)![0];
    const samples = [ADVERSARIAL, "\u00e9abc", "\u1E9Ea", "\u0390", "\u0958\u1FD3\u1FE3\u1FF7"];
    const script = `${source}\nJSON.stringify(${JSON.stringify(samples)}.map(foldCopies))`;
    expect(JSON.parse(execFileSync(OSASCRIPT, ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 60_000 }))).toEqual(samples.map(foldCopies));
  });

  test("re-check of 344c033c, R5-N2: a listed name holding \u00df or \u1e9e is charged the ss copy the name test makes of it, beside any fold", () => {
    const costOf = (names: string[], withTest: boolean) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
      const credential = withTest ? (scope.nameTest as typeof nameTest)(CREDENTIAL_NAME_SOURCES) : null;
      const result = measureOne("/r", null, Date.now() + 10_000, [], credential, false)!;
      return { cost: scope.COST as number, credentialNames: finishWalk(result.state).credentialNames };
    };
    const base = costOf([], true).cost;
    // One copy, a unit longer for each sharp s, at two bytes a unit: a name holding one is above U+007F.
    expect(costOf([".pgpa\u00df"], true)).toEqual({ cost: base + 2 * 7, credentialNames: 1 });
    expect(costOf([".PGPA\u1e9e"], true)).toEqual({ cost: base + 2 * 7, credentialNames: 1 });
    expect(costOf(["\u00df\u1e9eab.pem"], true)).toEqual({ cost: base + 2 * 10, credentialNames: 1 });
    // Four characters: folded twice to test it as a checkout name, and copied once for the name test.
    expect(costOf(["\u00dfabc"], true).cost - base).toBe(3 * foldCopies("\u00dfabc") * 2 + 2 * 5);
    // No sharp s, no copy; no name test, no copy.
    expect(costOf([".pgpass", "caf\u00e9.pem"], true)).toEqual({ cost: base, credentialNames: 2 });
    const without = costOf([], false).cost;
    expect(costOf([".pgpa\u00df"], false)).toEqual({ cost: without, credentialNames: null });
  });

  test("audit of B1 (22a1bd3b), S1: a listed name holding a ligature is charged the copy the name test makes of it, at its expanded length", () => {
    const costOf = (names: string[]) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
      const result = measureOne("/r", null, Date.now() + 10_000, [], (scope.nameTest as typeof nameTest)(CREDENTIAL_NAME_SOURCES), false)!;
      return { cost: scope.COST as number, credentialNames: finishWalk(result.state).credentialNames };
    };
    const base = costOf([]).cost;
    // A unit more for each character spelled with two letters, two more for each spelled with three, at two bytes a unit.
    expect(costOf(["kubecon\ufb01g"])).toEqual({ cost: base + 2 * 10, credentialNames: 1 });
    expect(costOf(["a.tf\ufb05ate"])).toEqual({ cost: base + 2 * 9, credentialNames: 1 });
    expect(costOf(["\u00df.tf\ufb06ate"])).toEqual({ cost: base + 2 * 10, credentialNames: 1 });
    expect(costOf(["x\ufb03y\ufb04z"])).toEqual({ cost: base + 2 * 9, credentialNames: 0 });
    expect(costOf(["\ufb00\ufb02\u1e9e.text"])).toEqual({ cost: base + 2 * 11, credentialNames: 0 });
    expect(costOf(["kubeconfig"])).toEqual({ cost: base, credentialNames: 1 });
  });

  test("re-check of b7316c93, finding 2: a listing stops charging, and measuring folds, once it passes the cap, which it would pass anyway", () => {
    const names = Array.from({ length: 10 }, (_, index) => `\u00e9ab${index}`);
    const listing = (cap: number) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
      const real = scope.foldCopies as (s: string) => number;
      let measured = 0;
      scope.foldCopies = (s: string) => ((measured += 1), real(s));
      scope.COST_CAP = cap;
      const result = measureOne("/r", null, Date.now() + 10_000, [], null, false)!;
      return { measured, cost: scope.COST as number, measure: finishWalk(result.state) };
    };
    // Each name is folded twice and measured once: 3 x 20 units, twice over above U+007F.
    const whole = listing(Infinity);
    expect(whole.measured).toBe(10);
    expect(whole.measure).toMatchObject({ files: 10, unreadableDirs: 0 });
    // Past the cap at the third name, the rest are never measured, and the folder is dropped as it was before.
    const over = listing(250);
    expect(over.measured).toBe(3);
    expect(over.cost).toBe(360);
    expect(over.measure).toMatchObject({ files: 0, privateBytes: null });
  });

  test("re-check of b7316c93, round 6, R6-N2: a four-character name holding a capital sharp s is charged its pieces too, in Node", () => {
    const costOf = (names: string[]) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
      measureOne("/r", null, Date.now() + 10_000, [], null, false);
      return scope.COST as number;
    };
    expect(foldCopies("\u1E9Eabc")).toBe(26);
    expect(costOf(["\u1E9Eabc"]) - costOf([])).toBe(3 * 26 * 2);
  });

  test("re-check of b7316c93, round 6, R6-N1: a listing that reaches the cap exactly, and is charged nothing after, is kept, as the final check keeps it", () => {
    const names = ["\u00e9ab0", "\u00e9ab1", "\u00e9ab2", "abcd"];
    const { scope, measureOne } = scripted({ "/r": names.map((name, index) => entry(name, { type: "file", inode: 90 + index })) });
    scope.COST_CAP = 360;
    const result = measureOne("/r", null, Date.now() + 10_000, [], null, false)!;
    expect(scope.COST).toBe(360);
    expect(finishWalk(result.state)).toMatchObject({ files: 4, unreadableDirs: 0 });
  });

  test("U4d fix 2: a folder joining a walk is charged its path as the walk's JSON spells it, twice over when it holds a character above U+007F", () => {
    const W = MEASURE_WALK_WEIGHT;
    const F = MEASURE_WALK_FOLDER_BYTES;
    // The cost of listing the root alone, with a deadline already past, and the walk that leaves.
    const rootOnly = (names: string[]) => {
      const { scope, measureOne } = scripted({ "/r": names.map((name) => entry(name)) });
      const result = measureOne("/r", null, 0, [], null, false)!;
      expect(result.state.stack).toEqual(names);
      return { cost: scope.COST as number, grown: JSON.stringify(result.state).length - JSON.stringify({ ...result.state, stack: [], stackFacts: [] }).length };
    };
    const plain = rootOnly(["abc", "defg"]);
    expect(plain.cost).toBe(W * (3 + F) + W * (4 + F));
    // A control character is six characters of JSON, a backslash or a quote two.
    const control = rootOnly(["\u0001\u0001\u0001", "a\u001f"]);
    expect(control.cost).toBe(W * (18 + F) + W * (7 + F));
    const escaped = rootOnly(["\\\\\\", 'a"b']);
    expect(escaped.cost).toBe(W * (6 + F) + W * (4 + F));
    // Up to U+007F a character is charged once; from U+0080 on the path is doubled, Latin-1 or not.
    expect(rootOnly(["ab\u007f"]).cost).toBe(W * (3 + F));
    expect(rootOnly(["\u0080"]).cost).toBe(2 * W * (1 + F));
    expect(rootOnly(["\u0085"]).cost).toBe(2 * W * (1 + F));
    expect(rootOnly(["é\u00ff"]).cost).toBe(2 * W * (2 + F));
    const cjk = rootOnly(["一二三", "\u0100"]);
    expect(cjk.cost).toBe(2 * W * (3 + F) + 2 * W * (1 + F));
    // One such name doubles every folder of the spawn's walks, those charged before it and those after: the walk's JSON is one string.
    expect(rootOnly(["abc", "一", "defg"]).cost).toBe(2 * (W * (3 + F) + W * (1 + F) + W * (4 + F)));
    expect(rootOnly(["abc", "\u0080", "defg"]).cost).toBe(2 * (W * (3 + F) + W * (1 + F) + W * (4 + F)));
    expect(rootOnly(["abc", "\u007f", "defg"]).cost).toBe(W * (3 + F) + W * (1 + F) + W * (4 + F));
    // Whatever the names, the charge covers what the walk's JSON grew by, at the bytes a character it is kept in.
    expect(plain.cost).toBeGreaterThanOrEqual(W * plain.grown);
    expect(control.cost).toBeGreaterThanOrEqual(W * control.grown);
    expect(escaped.cost).toBeGreaterThanOrEqual(W * escaped.grown);
    expect(cjk.cost).toBeGreaterThanOrEqual(W * 2 * cjk.grown);

    // Below the root the path above counts too, as written: its escapes and its slash.
    const deep = scripted({ "/r": [entry("\u0001")], "/r/\u0001": [entry("q"), entry("yz")] });
    deep.measureOne("/r", null, Date.now() + 10_000, [], null, false);
    expect(deep.scope.COST).toBe(W * (6 + F) + W * (6 + 1 + 1 + F) + W * (6 + 1 + 2 + F));
    // A path above that holds a character above U+007F doubles the folders under it, whoever listed it; one that stops at U+007F does not.
    for (const [above, times] of [["一", 2], ["\u0080", 2], ["\u007f", 1]] as const) {
      const tree = { "/r": [entry(above)], [`/r/${above}`]: [entry("x"), entry("yz")] };
      const stopped = scripted(tree).measureOne("/r", null, 0, [], null, false)!.state;
      expect(stopped.stack).toEqual([above]);
      const under = scripted(tree);
      under.measureOne("/r", JSON.parse(JSON.stringify(stopped)), Date.now() + 10_000, [], null, false);
      expect(under.listed[0]).toEqual([`/r/${above}`, { device: 5, inode: 78 }]);
      expect(under.scope.COST, above).toBe(times * (W * (1 + 1 + 1 + F) + W * (1 + 1 + 2 + F)));
    }
  });

  test("U4d fix 2: a file with more links than one is charged the row it may start, and no other file is", () => {
    const W = MEASURE_WALK_WEIGHT;
    const F = MEASURE_WALK_FOLDER_BYTES;
    const file = (name: string, over: Record<string, unknown>) => entry(name, { type: "file", inode: 123_456, links: 2, size: 9_000, allocated: 12_288, privateBytes: 8_192, entryCount: null, mountPoint: null, ...over });
    const cost = (entries: unknown[]) => {
      const { scope, measureOne } = scripted({ "/r": entries });
      const result = measureOne("/r", null, Date.now() + 10_000, [], null, false)!;
      return { cost: scope.COST as number, rows: JSON.stringify(result.state.multiLinks).length - 2 };
    };
    // [123456,2,1,8192] and a comma: the smaller of its private and allocated bytes, room for as many digits seen as links,
    // six brackets and commas, and what a row is charged beyond its characters.
    const one = cost([file("a", {})]);
    expect(one.cost).toBe(W * (6 + 2 * 1 + 4 + 6 + MEASURE_WALK_ROW_BYTES));
    expect(one.cost).toBe(W * (one.rows + 1 + MEASURE_WALK_ROW_BYTES));
    expect(cost([file("a", { inode: 9_007_199_254_740_991, links: 12, privateBytes: 99_999, allocated: 5 })]).cost).toBe(W * (16 + 2 * 2 + 1 + 6 + MEASURE_WALK_ROW_BYTES));
    // A row counts twice with the rest of the walk once a folder's name is above U+007F, whichever the listing gave first.
    expect(cost([file("a", {}), entry("一")]).cost).toBe(2 * one.cost + 2 * W * (1 + F));
    expect(cost([entry("一"), file("a", {})]).cost).toBe(2 * one.cost + 2 * W * (1 + F));
    expect(cost([file("a", {}), entry("é")]).cost).toBe(2 * one.cost + 2 * W * (1 + F));
    expect(cost([file("a", {}), entry("\u0080")]).cost).toBe(2 * one.cost + 2 * W * (1 + F));
    expect(cost([file("a", {}), entry("\u007f")]).cost).toBe(one.cost + W * (1 + F));
    // Each sighting is charged: the lister cannot tell which one starts the row.
    const pair = cost([file("a", {}), file("b", {})]);
    expect(pair.cost).toBe(2 * one.cost);
    expect(pair.rows).toBe(-2 + 2);
    // The files the walker starts no row for cost nothing: one link, dataless, private size unknown, or no file at all.
    expect(cost([file("a", { links: 1 }), file("b", { dataless: true }), file("c", { privateBytes: null }), file("d", { type: "symlink" }), file("e", { type: "other" })]).cost).toBe(0);
  });

  test("U4d fix 2: a spawn charges the walks it is sent by their JSON's length and a row's bytes for each hard-link row, twice over with all it lists after once a character of them is above U+007F", () => {
    const W = MEASURE_WALK_WEIGHT;
    const F = MEASURE_WALK_FOLDER_BYTES;
    // The whole script run on what it would read from its standard input, over roots whose listings are stood in for.
    const sent = (input: string, roots: string[] = []) => {
      const $ = { NSString: { alloc: { initWithDataEncoding: () => ({ js: input }) } }, NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: null } } };
      const scope: Record<string, unknown> = { ObjC: { import: () => undefined, bindFunction: () => undefined }, $ };
      runInNewContext(jxaMeasureScript(), scope);
      scope.statRoot = () => entry("r", { inode: 77, entryCount: null });
      scope.listDir = (path: string) => (path === "/r" ? [entry("abc")] : []);
      const out = JSON.parse((scope.run as (argv: string[]) => string)(["0", "list", "1000", "1000000000", "[]", "[]", "501", ...roots])) as unknown[];
      expect(out).toHaveLength(roots.length);
      return scope.COST as number;
    };
    const walk = (folder: string, rows: number[][]) => ({ v: 8, stack: [folder], stackFacts: [[null, null, null]], oversize: [], oversizeFacts: [], multiLinks: rows });
    const rows = [[1, 2, 1, 0], [2, 2, 1, 0], [3, 3, 2, 9]];
    expect(sent("")).toBe(0);
    expect(sent("[null]")).toBe(W * 6);
    const latin = JSON.stringify([walk("\u007f", rows), null, walk("x", [[4, 2, 1, 0]])]);
    expect(sent(latin)).toBe(W * (latin.length + MEASURE_WALK_ROW_BYTES * 4));
    for (const folder of ["一", "é", "\u0080", "\u0085", "\u00ff"]) {
      const outside = JSON.stringify([walk(folder, rows)]);
      expect(sent(outside), folder).toBe(2 * W * (outside.length + MEASURE_WALK_ROW_BYTES * 3));
    }
    // What it lists after is charged with it: a folder once beside a walk whose names stop at U+007F, twice beside one with a name above.
    const beside = (folder: string) => JSON.stringify([null, walk(folder, [])]);
    expect(sent(beside("\u007f"), ["/r"])).toBe(W * beside("\u007f").length + W * (3 + F));
    for (const folder of ["一", "é", "\u0080"]) expect(sent(beside(folder), ["/r"]), folder).toBe(2 * W * beside(folder).length + 2 * W * (3 + F));
  });

  test("re-check of 7ac8bebc, finding 3: carrying a walk costs double from the first character above U+007F, and not before", () => {
    const W = MEASURE_WALK_WEIGHT;
    const walk = (folder: string, rows: number[][] = []) =>
      ({ v: 8, stack: [folder], stackFacts: [[null, null, null]], oversize: [], oversizeFacts: [], multiLinks: rows }) as unknown as WalkState;
    const length = (state: WalkState) => JSON.stringify(state).length;
    for (const folder of ["abc", "~", "\u007f", "a\u0001\\"]) expect(carriedWalkCost(walk(folder)), JSON.stringify(folder)).toBe(W * length(walk(folder)));
    for (const folder of ["\u0080", "\u0085", "é", "\u00ff", "\u0100", "一", "\u{1F642}"]) {
      expect(carriedWalkCost(walk(folder)), JSON.stringify(folder)).toBe(2 * W * length(walk(folder)));
    }
    const rows = [[1, 2, 1, 0], [2, 3, 2, 9]];
    expect(carriedWalkCost(walk("x", rows))).toBe(W * (length(walk("x", rows)) + 2 * MEASURE_WALK_ROW_BYTES));
    expect(carriedWalkCost(walk("\u0080", rows))).toBe(2 * W * (length(walk("\u0080", rows)) + 2 * MEASURE_WALK_ROW_BYTES));
  });

  test("U4d fix 2: the script holds the walker's four functions exactly as their sources read, once each, and asks the walker's own test before it resumes", () => {
    const script = jxaMeasureScript();
    for (const source of [walkTree, bareRepositoryShape, resumableWalk, nameTest]) {
      expect(script.split(source.toString()).length - 1, source.name).toBe(1);
      expect(script.split(`function ${source.name}(`).length - 1, source.name).toBe(1);
    }
    // A stored walk the walker would not resume: the root's facts are read again, and the root is asked for by them.
    const tree = { "/r": [entry("sub")], "/r/sub": [] };
    const stopped = scripted(tree).measureOne("/r", null, 0, [], null, false)!.state;
    expect(stopped.stack).toEqual(["sub"]);
    for (const resume of [
      { ...stopped, stackFacts: [] },
      { ...stopped, stackFacts: [...stopped.stackFacts, [null, null, null]] },
      { ...stopped, oversizeFacts: [[null, null, null]] },
      { ...stopped, v: 4 },
    ]) {
      const { listed, measureOne } = scripted(tree);
      const result = measureOne("/r", JSON.parse(JSON.stringify(resume)), Date.now() + 10_000, [], null, false)!;
      expect(listed).toEqual([["/r", { device: 5, inode: 77 }], ["/r/sub", { device: 5, inode: 78 }]]);
      expect(finishWalk(JSON.parse(JSON.stringify(result.state)) as WalkState)).toMatchObject({ mounts: 0, dirs: 1, unreadableDirs: 0 });
    }
    // One it resumes is not read again: only the waiting folder is listed.
    const resumed = scripted(tree);
    resumed.scope.statRoot = () => null;
    resumed.measureOne("/r", JSON.parse(JSON.stringify(stopped)), Date.now() + 10_000, [], null, false);
    expect(resumed.listed).toEqual([["/r/sub", { device: 5, inode: 78 }]]);
  });
});
