/*
 * The linux platform adapter (ADR 011 decision 5) against a fake /proc and a
 * real temp tree with an injected filesystem type, so it runs on any host.
 * Private bytes are exact only where blocks cannot be shared; anywhere else
 * they are null, never a guess.
 */
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLinuxAdapter } from "../src/resources/platform/linux.ts";
import { processesUnder, type ProcessRecord } from "../src/resources/platform/types.ts";
import { finishWalk, type WalkState } from "../src/resources/platform/walker.ts";
import { AUDIT_R5N2_CREDENTIAL_SPELLINGS, AUDIT_R5N2_OTHER_SPELLINGS } from "./fixtures/resources/audit-344c033c-r5n2.ts";
import { AUDIT_B1_LIGATURE_SPELLINGS } from "./fixtures/resources/audit-b1-22a1bd3b.ts";

/** lstat faults by exact path: an errno to throw, or "device" to report the entry on another device. */
const lstatFaults = vi.hoisted(() => new Map<string, string>());
/** readdir answers by exact path: the names to give instead of the folder's own, or something to do while it lists. */
const readdirFaults = vi.hoisted(() => new Map<string, Buffer[] | (() => void)>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const lstatSync = ((path: string, ...rest: unknown[]) => {
    const fault = lstatFaults.get(String(path));
    if (fault !== undefined && fault !== "device") throw Object.assign(new Error(`${fault}: injected by the test`), { code: fault });
    const stat = (actual.lstatSync as (...args: unknown[]) => import("node:fs").Stats)(path, ...rest);
    if (fault !== "device") return stat;
    return Object.assign(Object.create(Object.getPrototypeOf(stat) as object) as import("node:fs").Stats, stat, { dev: stat.dev + 1 });
  }) as typeof actual.lstatSync;
  const readdirSync = ((path: string, ...rest: unknown[]) => {
    const fault = readdirFaults.get(String(path));
    if (Array.isArray(fault)) return fault;
    const names = (actual.readdirSync as (...args: unknown[]) => unknown)(path, ...rest);
    if (typeof fault === "function") fault();
    return names;
  }) as typeof actual.readdirSync;
  return { ...actual, lstatSync, readdirSync, default: { ...actual, lstatSync, readdirSync } };
});

const EXT4 = 0xef53;
const BTRFS = 0x9123683e;

let base = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "seorak-resources-linux-")));
});

afterEach(() => {
  lstatFaults.clear();
  readdirFaults.clear();
  rmSync(base, { recursive: true, force: true });
});

function write(path: string, bytes: number): string {
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

const allocated = (path: string) => Number(lstatSync(path).blocks) * 512;

function fakeProc(): string {
  const proc = join(base, "proc");
  const pid = (n: number, uid: number, links: Record<string, string>, fds: Record<string, string> = {}) => {
    mkdirSync(join(proc, String(n), "fd"), { recursive: true });
    writeFileSync(join(proc, String(n), "status"), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(proc, String(n), name));
    for (const [fd, target] of Object.entries(fds)) symlinkSync(target, join(proc, String(n), "fd", fd));
  };
  pid(100, 1000, { cwd: "/w/repo", exe: "/w/repo/bin/tool" }, {
    "0": "/dev/null",
    "3": "/w/repo/out.log",
    "4": "socket:[41234]",
    "5": "pipe:[999]",
  });
  pid(200, 0, { cwd: "/w/repo" }, { "3": "socket:[51000]" });
  pid(300, 1000, { cwd: "/" }, { "7": "socket:[51000]" });
  mkdirSync(join(proc, "net"));
  const header = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  writeFileSync(
    join(proc, "net", "tcp"),
    `${header}\n   0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41234 1 0 100 0 0 10 0\n`,
  );
  writeFileSync(
    join(proc, "net", "tcp6"),
    `${header}\n   0: 00000000000000000000000000000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 51000 1 0 100 0 0 10 0\n`,
  );
  return proc;
}

const flags = { shell: false, stdioMcpServer: false };
const table: ProcessRecord[] = [
  { pid: 100, ppid: 1, uid: 1000, startedAtMs: 5, command: "node", rssBytes: 10, ...flags },
  { pid: 200, ppid: 1, uid: 0, startedAtMs: 6, command: "sshd", rssBytes: 10, ...flags },
  { pid: 300, ppid: 1, uid: 1000, startedAtMs: 7, command: "python", rssBytes: 10, ...flags },
];

describe("linux adapter", () => {
  test("on a filesystem without shared blocks, private bytes are allocated blocks with every link inside", async () => {
    const tree = join(base, "tree");
    mkdirSync(join(tree, "sub"), { recursive: true });
    const unique = write(join(tree, "a.bin"), 5_000);
    write(join(tree, "linked"), 9_000);
    linkSync(join(tree, "linked"), join(tree, "sub", "linked-2"));
    write(join(base, "outside"), 7_000);
    linkSync(join(base, "outside"), join(tree, "shared"));
    symlinkSync(join(base, "outside"), join(tree, "sym"));

    const adapter = createLinuxAdapter({ fsType: () => EXT4 });
    const measure = finishWalk((await adapter.measureTree(tree, { budgetMs: 10_000 }))!.state);
    expect(measure.privateBytes).toBe(allocated(unique) + allocated(join(tree, "linked")));
    expect(measure.sharedHardLinks).toBe(1);
    expect(measure.symlinks).toBe(1);
    expect(measure.files).toBe(4);
    expect(adapter.bytesBasis).toBe("allocated_unshared");
  });

  test("where blocks can be shared or the filesystem is unknown, private bytes are null", async () => {
    const tree = join(base, "tree");
    mkdirSync(tree);
    write(join(tree, "a.bin"), 5_000);
    for (const fsType of [() => BTRFS, () => null]) {
      const measure = finishWalk((await createLinuxAdapter({ fsType }).measureTree(tree, { budgetMs: 10_000 }))!.state);
      expect(measure.privateBytes).toBeNull();
      expect(measure.allocatedBytes).toBe(allocated(join(tree, "a.bin")));
    }
  });

  test("measures many roots in one call, in order, until the budget runs out", async () => {
    const tree = join(base, "tree");
    mkdirSync(join(tree, "a"), { recursive: true });
    write(join(tree, "a", "f.bin"), 5_000);
    const file = write(join(base, "one.bin"), 3_000);
    let clock = 0;
    const adapter = createLinuxAdapter({ fsType: () => EXT4, now: () => clock });
    const results = await adapter.measureMany(
      [{ path: tree }, { path: file }, { path: join(base, "missing") }],
      { budgetMs: 10_000 },
    );
    expect(results!.map((r) => (r === null ? null : finishWalk(r.state).files))).toEqual([1, 1, null]);
    // Past the deadline after the first root: the rest wait for the next call.
    const adapter2 = createLinuxAdapter({ fsType: () => EXT4, now: () => (clock += 1_000) });
    expect(await adapter2.measureMany([{ path: tree }, { path: file }], { budgetMs: 500 })).toHaveLength(1);
  });

  test("finds checkouts, bare repositories and credential names in the tree it walks", async () => {
    const root = join(base, "finds");
    mkdirSync(join(root, "sub", ".git", "objects"), { recursive: true });
    mkdirSync(join(root, "mirror.git", "objects"), { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: /elsewhere\n");
    writeFileSync(join(root, "sub", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(root, "mirror.git", "HEAD"), "ref: refs/heads/main\n");
    for (const name of ["credentials.json", ".hidden.pem", "SERVER.KEY", "plain.txt"]) write(join(root, name), 10);
    write(join(root, "sub", ".env.local"), 10);
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000 });
    expect(result?.done).toBe(true);
    const measure = finishWalk(result!.state);
    expect(measure.git).toEqual({ atRoot: true, below: 1, bare: 1 });
    expect(measure.credentialNames).toBe(4);
    // A file root is its own only entry, so its own name is what the catalog checks.
    const lone = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(join(root, "SERVER.KEY"), { budgetMs: 10_000 }))!.state);
    expect(lone.credentialNames).toBe(1);
  });

  // Each in a folder of its own, so a volume that takes them for one name (macOS's) holds them all as well.
  test("re-check of 344c033c, R5-N2: counts each spelling of a catalog name with \u00df or \u1e9e for ss", async () => {
    const root = join(base, "sharp");
    AUDIT_R5N2_CREDENTIAL_SPELLINGS.forEach(([name], index) => {
      mkdirSync(join(root, String(index)), { recursive: true });
      write(join(root, String(index), name), 10);
    });
    AUDIT_R5N2_OTHER_SPELLINGS.forEach(([name], index) => mkdirSync(join(root, `other-${index}`, name), { recursive: true }));
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000 });
    expect(result?.done).toBe(true);
    expect(finishWalk(result!.state).credentialNames).toBe(AUDIT_R5N2_CREDENTIAL_SPELLINGS.length);
  });

  test("audit of B1 (22a1bd3b), S1: counts each ligature spelling of a catalog name", async () => {
    const root = join(base, "ligature");
    AUDIT_B1_LIGATURE_SPELLINGS.forEach(([name], index) => {
      mkdirSync(join(root, String(index)), { recursive: true });
      write(join(root, String(index), name), 10);
    });
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000 });
    expect(result?.done).toBe(true);
    expect(finishWalk(result!.state).credentialNames).toBe(AUDIT_B1_LIGATURE_SPELLINGS.length);
  });

  test("U4d4: the walk reads the root's device and enters every folder on it", async () => {
    const tree = join(base, "tree");
    mkdirSync(join(tree, "sub", "deeper"), { recursive: true });
    const unique = write(join(tree, "sub", "deeper", "a.bin"), 5_000);
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 });
    expect(result!.state).toMatchObject({ v: 8, rootDevice: Number(lstatSync(tree).dev), mounts: 0 });
    expect(finishWalk(result!.state).privateBytes).toBe(allocated(unique));
  });

  test("U4d4: a folder on another device is not entered, and leaves the size unknown", async () => {
    const tree = join(base, "tree");
    mkdirSync(join(tree, "mounted"), { recursive: true });
    write(join(tree, "mounted", "inside.bin"), 5_000);
    write(join(tree, "a.bin"), 5_000);
    lstatFaults.set(join(tree, "mounted"), "device");
    const measure = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
    expect(measure).toMatchObject({ mounts: 1, files: 1, dirs: 1, privateBytes: null, git: null });
  });

  test("U4d4: a folder whose entries cannot be checked is unreadable; an entry gone since the listing is dropped", async () => {
    const tree = join(base, "tree");
    const shut = join(tree, "shut");
    mkdirSync(shut, { recursive: true });
    write(join(shut, "a.bin"), 5_000);
    const kept = write(join(tree, "kept.bin"), 5_000);
    write(join(tree, "gone.bin"), 5_000);
    lstatFaults.set(join(tree, "gone.bin"), "ENOENT");
    // Listable, but its entries cannot be looked up: EACCES.
    chmodSync(shut, 0o444);
    try {
      const measure = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
      expect(measure).toMatchObject({ unreadableDirs: 1, files: 1, privateBytes: null });
      expect(measure.allocatedBytes).toBe(allocated(kept));
    } finally {
      chmodSync(shut, 0o755);
    }
    // The same tree, open again: only the gone entry is missing, and the measure is whole.
    const open = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
    expect(open).toMatchObject({ unreadableDirs: 0, files: 2, privateBytes: allocated(kept) + allocated(join(shut, "a.bin")) });
  });

  test("U4d4: a stored walk of an older version starts over from the root's own facts", async () => {
    const tree = join(base, "tree");
    mkdirSync(join(tree, "sub"), { recursive: true });
    const unique = write(join(tree, "sub", "a.bin"), 5_000);
    const v3 = { v: 3, stack: ["sub"], oversize: [], apparent: 0, allocated: 0, privateSingle: 0, privateKnown: true, files: 0, dirs: 1, symlinks: 0, others: 0, newestMtimeMs: null, datalessFiles: 0, datalessDirs: 0, unreadable: 0, multiLinks: [], cloneIds: [], entries: 1, gitAtRoot: false, gitBelow: 0, bareRepos: 0, credentialNames: 0 };
    const v4 = { ...v3, v: 4, rootDevice: Number(lstatSync(tree).dev), mounts: 0, expected: { "/sub": 1 } };
    // Version 5 took no status change time, owner or mode.
    const v5 = { ...v3, v: 5, rootDevice: Number(lstatSync(tree).dev), mounts: 0, stackFacts: [[null, null, null]], oversizeFacts: [] };
    for (const old of [v3, v4, v5]) {
      const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000, resume: old as never });
      expect(result!.state, `v${old.v}`).toMatchObject({ v: 8, rootDevice: Number(lstatSync(tree).dev), mounts: 0 });
      expect(finishWalk(result!.state).privateBytes).toBe(allocated(unique));
    }
  });

  test("U4d fix: a name whose bytes are not UTF-8 makes its folder unreadable, and nothing in it is counted", async () => {
    const tree = join(base, "tree");
    const odd = join(tree, "odd");
    mkdirSync(odd, { recursive: true });
    write(join(odd, "ok.txt"), 5_000);
    mkdirSync(join(odd, ".git"));
    write(join(tree, "caf\u00e9.txt"), 5_000);
    // caf\xE9 in Latin-1, as another filesystem could hold it: read as UTF-8 it is café with a replacement character.
    readdirFaults.set(odd, [Buffer.from("ok.txt"), Buffer.from(".git"), Buffer.from([0x63, 0x61, 0x66, 0xe9])]);
    const measure = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
    expect(measure).toMatchObject({ unreadableDirs: 1, files: 1, privateBytes: null, git: null, credentialNames: null });
    // Without the odd name the same folder lists in full, and a UTF-8 name outside the ASCII range is read as itself.
    readdirFaults.clear();
    const whole = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
    expect(whole).toMatchObject({ unreadableDirs: 0, files: 2, git: { atRoot: false, below: 1, bare: 0 } });
  });

  /** root/a/b holding one file, walked one listing a call until a/b waits. */
  async function queued() {
    const root = join(base, "root");
    mkdirSync(join(root, "a", "b"), { recursive: true });
    write(join(root, "a", "b", "kept.bin"), 3_000);
    // No time at all: each call lists one folder.
    const adapter = createLinuxAdapter({ fsType: () => EXT4, now: () => 1_000 });
    const first = await adapter.measureTree(root, { budgetMs: 0 });
    const second = await adapter.measureTree(root, { budgetMs: 0, resume: first!.state });
    expect(second!.state.stack).toEqual(["a/b"]);
    return { root, adapter, state: JSON.parse(JSON.stringify(second!.state)) as WalkState };
  }

  test("U4d fix: a folder above a waiting one swapped for a link to another folder: the waiting one is unreadable, and nothing found there is counted", async () => {
    const { root, state } = await queued();
    const elsewhere = join(base, "elsewhere");
    mkdirSync(join(elsewhere, "b", ".git"), { recursive: true });
    write(join(elsewhere, "b", "credentials.json"), 10);
    renameSync(join(root, "a"), join(base, "aside"));
    symlinkSync(elsewhere, join(root, "a"));
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: state });
    expect(result!.done).toBe(true);
    expect(result!.state.gitBelow).toBe(0);
    expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null, credentialNames: null });
  });

  test("U4d fix: a waiting folder moved out and a link to it left in its place is unreadable, never followed", async () => {
    const { root, state } = await queued();
    const moved = join(base, "moved");
    renameSync(join(root, "a", "b"), moved);
    symlinkSync(moved, join(root, "a", "b"));
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: state });
    expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null });
  });

  test("U4d fix: a folder swapped for a link before its listing and back while it lists is unreadable: it is checked before it is read", async () => {
    const { root, state } = await queued();
    const b = join(root, "a", "b");
    const elsewhere = join(base, "elsewhere-b");
    mkdirSync(join(elsewhere, ".git"), { recursive: true });
    write(join(elsewhere, "kept.bin"), 9_000);
    renameSync(b, join(base, "aside-b"));
    symlinkSync(elsewhere, b);
    readdirFaults.set(b, () => {
      rmSync(b);
      renameSync(join(base, "aside-b"), b);
    });
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: state });
    expect(result!.state.gitBelow).toBe(0);
    expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null });
  });

  test("U4d fix: a folder replaced while it is listed is unreadable: it is checked again once its entries are read", async () => {
    const { root, state } = await queued();
    const b = join(root, "a", "b");
    readdirFaults.set(b, () => {
      renameSync(b, join(base, "aside-b"));
      mkdirSync(b);
    });
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: state });
    expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null });
  });

  test("U4d fix: a root replaced while it is listed is unreadable: the root is checked by the identity its own lstat found", async () => {
    const root = join(base, "replaced-root");
    mkdirSync(join(root, "sub"), { recursive: true });
    write(join(root, "kept.bin"), 9_000);
    readdirFaults.set(root, () => {
      renameSync(root, join(base, "aside-root"));
      mkdirSync(root);
    });
    const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000 });
    expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 1, files: 0, dirs: 0, privateBytes: null });
  });

  test("U4d fix 2: a stored walk of this version whose facts do not line up with its folders starts over from the root's own facts", async () => {
    const { root, state } = await queued();
    const kept = allocated(join(root, "a", "b", "kept.bin"));
    for (const broken of [
      { ...state, stackFacts: [] },
      { ...state, stackFacts: [...state.stackFacts, [null, null, null]] },
      { ...state, oversizeFacts: [[null, null, null]] },
    ]) {
      const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: JSON.parse(JSON.stringify(broken)) as never });
      expect(result!.state).toMatchObject({ v: 8, rootDevice: Number(lstatSync(root).dev), mounts: 0 });
      expect(finishWalk(result!.state)).toMatchObject({ unreadableDirs: 0, mounts: 0, files: 1, dirs: 2, privateBytes: kept });
    }
  });

  test("U4d fix 2: a waiting folder that cannot be looked up, for any reason, is unreadable, and nothing in it is counted", async () => {
    const { root, state } = await queued();
    for (const code of ["EACCES", "EIO", "ELOOP", "ENOENT"]) {
      lstatFaults.set(join(root, "a", "b"), code);
      const result = await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(root, { budgetMs: 10_000, resume: JSON.parse(JSON.stringify(state)) as WalkState });
      expect(result!.done, code).toBe(true);
      expect(finishWalk(result!.state), code).toMatchObject({ unreadableDirs: 1, files: 0, privateBytes: null, git: null });
    }
  });

  test("U4d fix: an entry whose lookup fails for any reason but its removal makes its folder unreadable", async () => {
    for (const code of ["ELOOP", "EIO", "EACCES", "ENAMETOOLONG"]) {
      const tree = join(base, `faults-${code}`);
      mkdirSync(join(tree, "sub"), { recursive: true });
      write(join(tree, "sub", "a.bin"), 5_000);
      write(join(tree, "kept.bin"), 5_000);
      lstatFaults.set(join(tree, "sub", "a.bin"), code);
      const measure = finishWalk((await createLinuxAdapter({ fsType: () => EXT4 }).measureTree(tree, { budgetMs: 10_000 }))!.state);
      expect(measure, code).toMatchObject({ unreadableDirs: 1, files: 1, privateBytes: null });
    }
  });

  test("a file root is measured as itself, and a missing path is null", async () => {
    const file = write(join(base, "one.bin"), 3_000);
    const adapter = createLinuxAdapter({ fsType: () => EXT4 });
    const measure = finishWalk((await adapter.measureTree(file, { budgetMs: 10_000 }))!.state);
    expect(measure.files).toBe(1);
    expect(measure.privateBytes).toBe(allocated(file));
    expect(await adapter.measureTree(join(base, "missing"), { budgetMs: 10_000 })).toBeNull();
  });

  test("one snapshot of the user's own processes from /proc", async () => {
    const adapter = createLinuxAdapter({
      procRoot: fakeProc(),
      uid: 1000,
      readTable: async () => table,
    });
    const snapshot = await adapter.processSnapshot({ timeoutMs: 1_000 });
    expect(snapshot!.processes.map((p) => p.pid)).toEqual([100, 300]);
    expect(snapshot!.cwd).toEqual(new Map([[100, "/w/repo"]]));
    expect(snapshot!.text).toEqual(new Map([[100, ["/w/repo/bin/tool"]]]));
    expect(snapshot!.open).toEqual(new Map([[100, ["/dev/null", "/w/repo/out.log"]]]));
    expect(processesUnder(snapshot!, "/w/repo")).toEqual([
      { pid: 100, startedAtMs: 5, command: "node", how: ["cwd", "open", "text"] },
    ]);

    const narrowed = await adapter.processSnapshot({ timeoutMs: 1_000, pids: [100], underRoots: ["/w/repo/bin"] });
    expect(narrowed!.open.get(100)).toBeUndefined();
    expect(narrowed!.text.get(100)).toEqual(["/w/repo/bin/tool"]);
    // Re-check of 362068bc, S1: narrowed to a root spelled in another case or Unicode form, the names in it are kept, as
    // processesUnder compares them.
    for (const root of ["/W/REPO/BIN", "/w/Repo/Bin/"]) {
      const recased = await adapter.processSnapshot({ timeoutMs: 1_000, pids: [100], underRoots: [root] });
      expect(recased!.text.get(100), root).toEqual(["/w/repo/bin/tool"]);
      expect(processesUnder(recased!, root).map((use) => use.how), root).toEqual([["text"]]);
    }
  });

  test("re-check of 344c033c, N1: narrowed to a root holding a capital, a name spelled as the root or in another case is kept, as processesUnder compares them", async () => {
    // One process with its working directory, program and two open files under /w/Proj, spelled as the root and in capitals, and one file elsewhere.
    const proc = join(base, "proc-cased");
    mkdirSync(join(proc, "400", "fd"), { recursive: true });
    writeFileSync(join(proc, "400", "status"), "Name:\tx\nUid:\t1000\t1000\t1000\t1000\n");
    symlinkSync("/w/Proj", join(proc, "400", "cwd"));
    symlinkSync("/w/PROJ/bin/tool", join(proc, "400", "exe"));
    symlinkSync("/w/Proj/out.log", join(proc, "400", "fd", "3"));
    symlinkSync("/w/PROJ/err.log", join(proc, "400", "fd", "4"));
    symlinkSync("/w/other/x.log", join(proc, "400", "fd", "5"));
    const row: ProcessRecord = { pid: 400, ppid: 1, uid: 1000, startedAtMs: 8, command: "node", rssBytes: 10, ...flags };
    const adapter = createLinuxAdapter({ procRoot: proc, uid: 1000, readTable: async () => [row] });
    for (const root of ["/w/Proj", "/w/proj", "/W/PROJ/"]) {
      const snapshot = await adapter.processSnapshot({ timeoutMs: 1_000, pids: [400], underRoots: [root] });
      expect(snapshot!.cwd, root).toEqual(new Map([[400, "/w/Proj"]]));
      expect(snapshot!.text, root).toEqual(new Map([[400, ["/w/PROJ/bin/tool"]]]));
      expect(snapshot!.open, root).toEqual(new Map([[400, ["/w/Proj/out.log", "/w/PROJ/err.log"]]]));
      expect(processesUnder(snapshot!, root), root).toEqual([{ pid: 400, startedAtMs: 8, command: "node", how: ["cwd", "open", "text"] }]);
    }
  });

  test("U-B1 part 2: the snapshot's one table read is handed the caller's session hosts question", async () => {
    const hosts = () => new Set<number>([100]);
    const calls: unknown[][] = [];
    const adapter = createLinuxAdapter({
      procRoot: fakeProc(),
      uid: 1000,
      readTable: async (...args) => {
        calls.push(args);
        return table;
      },
    });
    await adapter.processSnapshot({ timeoutMs: 1_000, sessionHosts: hosts });
    await adapter.processSnapshot({ timeoutMs: 1_000 });
    expect(calls.map((call) => call[3])).toEqual([hosts, undefined]);
  });

  test("a process table that cannot be read is null, not empty", async () => {
    const adapter = createLinuxAdapter({ procRoot: fakeProc(), uid: 1000, readTable: async () => null });
    expect(await adapter.processSnapshot({ timeoutMs: 1_000 })).toBeNull();
  });

  test("listening ports join /proc/net/tcp to the user's own pids by socket inode", async () => {
    const adapter = createLinuxAdapter({ procRoot: fakeProc(), uid: 1000, readTable: async () => table });
    expect(await adapter.listeningPorts({ timeoutMs: 1_000 })).toEqual([
      { pid: 100, port: 5173, address: "127.0.0.1" },
      { pid: 300, port: 8080, address: "0:0:0:0:0:0:0:0" },
    ]);
    expect(await adapter.listeningPorts({ timeoutMs: 1_000, pids: [300] })).toEqual([
      { pid: 300, port: 8080, address: "0:0:0:0:0:0:0:0" },
    ]);
    const empty = createLinuxAdapter({ procRoot: join(base, "no-proc"), uid: 1000 });
    expect(await empty.listeningPorts({ timeoutMs: 1_000 })).toBeNull();
  });

  test("nothing on linux is iCloud-synced or behind a privacy prompt", async () => {
    const adapter = createLinuxAdapter();
    expect(await adapter.syncState("/home/u/Documents/x")).toEqual({ synced: false });
    expect(adapter.isPrivacyProtected("/home/u/Documents/x")).toBe(false);
    const space = adapter.volumeSpace(base);
    expect(space!.totalBytes).toBeGreaterThan(0);
  });
});
