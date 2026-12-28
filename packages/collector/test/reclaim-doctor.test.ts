/**
 * `seorak reclaim doctor`: the folders it reads, what it says of each, and that it changes nothing. Every real read is
 * of folders this file makes in its own temp dir; no test reads the real Trash, temp root or a real checkout.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { agentDataParents, cacheParents, registeredCheckoutTops, setAsideRoots } from "../src/actions/kinds.ts";
import { BSD_FLAG_PRIMARIES, FLAG_PRIMARIES, readBsdFlags, readFlags } from "../src/actions/locks.ts";
import { run } from "../src/cli.ts";
import {
  LS,
  STOCK_TRASH_ACL,
  defaultDoctorReaders,
  doctorExitCode,
  doctorFolders,
  doctorJson,
  formatDoctor,
  isStockTrashAclOnly,
  parseStockTrashAclOnly,
  readDoctor,
  type DoctorFolder,
  type DoctorReaders,
  type DoctorReport,
} from "../src/reclaim-doctor.ts";

const onDarwin = process.platform === "darwin";

/** The user the fake readers read as, and its groups. */
const ME = 501;
const MY_GROUPS = [20, 12];

/** A folder's lstat as the doctor sees it: a folder (mode 755, this user's, unless given), a link, a plain file or a FIFO. */
function stat(kind: "dir" | "link" | "file" | "fifo", own: { mode?: number; uid?: number; gid?: number } = {}): Stats {
  return {
    isSymbolicLink: () => kind === "link",
    isDirectory: () => kind === "dir",
    isFile: () => kind === "file",
    isFIFO: () => kind === "fifo",
    isSocket: () => false,
    isCharacterDevice: () => false,
    isBlockDevice: () => false,
    mode: own.mode ?? 0o755,
    uid: own.uid ?? ME,
    gid: own.gid ?? 20,
  } as Stats;
}

/** A thrown system error with its code, as node:fs throws one. */
function systemError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: refused`), { code });
}

/** Readers that answer from a table and record every call; the clock moves only when a read says it took time. */
function fakeReaders(table: {
  lstat?: Record<string, Stats | undefined | NodeJS.ErrnoException>;
  flags?: Record<string, { answer: "clear" | "flagged" | null; tookMs?: number }>;
  stockTrashAcl?: Record<string, boolean>;
  open?: Record<string, NodeJS.ErrnoException | undefined>;
  platform?: string;
  interactive?: boolean;
  uid?: number;
}) {
  let now = 0;
  const calls = {
    lstat: [] as string[],
    flags: [] as Array<{ paths: readonly string[]; timeoutMs: number }>,
    stockTrashAcl: [] as Array<{ path: string; timeoutMs: number }>,
    open: [] as string[],
  };
  const readers: DoctorReaders = {
    platform: table.platform ?? "darwin",
    interactive: table.interactive ?? true,
    uid: table.uid ?? ME,
    groups: MY_GROUPS,
    timeoutMs: 5_000,
    clock: () => now,
    lstat: (path) => {
      calls.lstat.push(path);
      const found = table.lstat?.[path];
      if (found instanceof Error) throw found;
      return found;
    },
    readFlags: async (paths, timeoutMs) => {
      calls.flags.push({ paths, timeoutMs });
      const found = table.flags?.[paths[0]!] ?? { answer: "clear" };
      now += found.tookMs ?? 3;
      return found.answer;
    },
    isStockTrashAclOnly: async (path, timeoutMs) => {
      calls.stockTrashAcl.push({ path, timeoutMs });
      return table.stockTrashAcl?.[path] ?? false;
    },
    open: (path) => {
      calls.open.push(path);
      const error = table.open?.[path];
      if (error !== undefined) throw error;
    },
  };
  return { readers, calls };
}

/**
 * The source modules reached from `roots` (each relative to src/), through every import and export-from but types
 * alone, and, with `dynamic`, every literal import() too. Relative to src/.
 */
function reachedFrom(roots: readonly string[], options: { dynamic: boolean }): string[] {
  const src = new URL("../src/", import.meta.url).pathname;
  const reached = new Set<string>();
  const walk = (file: string) => {
    if (reached.has(file)) return;
    reached.add(file);
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const specifiers: string[] = [];
    const visit = (node: ts.Node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly === true : node.isTypeOnly;
        if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
      }
      if (options.dynamic && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) {
        specifiers.push(node.arguments[0].text);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    for (const specifier of specifiers) {
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      if (existsSync(target) && lstatSync(target).isFile()) walk(target);
    }
  };
  for (const root of roots) walk(join(src, root));
  return [...reached].map((file) => relative(src, file));
}

describe("the folders the doctor reads", () => {
  test("a registry gives the runner and the doctor its absolute top-level folders and nothing else", () => {
    const registry = {
      a: { toplevel: "/Users/dev/app" },
      b: { toplevel: "relative/app" },
      c: undefined,
      d: {},
      e: { toplevel: 5 },
      f: { toplevel: "/Users/dev/site" },
    };
    expect(registeredCheckoutTops(registry)).toEqual(["/Users/dev/app", "/Users/dev/site"]);
    expect(registeredCheckoutTops({})).toEqual([]);
  });

  test("the set-aside roots are the configured roots, the checkouts, then the cache and agent data parents, each once with the first role it was named for", () => {
    const home = "/Users/dev";
    const caches = cacheParents("darwin", home);
    const agentData = agentDataParents("darwin", home);
    // Both catalogs name folders under HOME, so a duplicate below is a real one.
    expect(caches.length).toBeGreaterThan(0);
    expect(agentData.length).toBeGreaterThan(0);
    const roots = setAsideRoots({
      configuredRoots: ["/private/var/folders/xx/T", caches[0]!],
      registeredCheckouts: ["/Users/dev/app", "/private/var/folders/xx/T", "/Users/dev/site"],
      platform: "darwin",
      home,
    });
    expect(roots.slice(0, 4)).toEqual([
      { path: "/private/var/folders/xx/T", role: "configured" },
      { path: caches[0], role: "configured" },
      { path: "/Users/dev/app", role: "checkout" },
      { path: "/Users/dev/site", role: "checkout" },
    ]);
    expect(roots.slice(4)).toEqual([
      ...caches.slice(1).map((path) => ({ path, role: "cache" })),
      ...agentData.filter((path) => !caches.includes(path)).map((path) => ({ path, role: "agent_data" })),
    ]);
    expect(new Set(roots.map((root) => root.path)).size).toBe(roots.length);
  });

  test("the doctor reads every set-aside root and then the Trash, the Trash once", () => {
    const input = { configuredRoots: ["/private/var/folders/xx/T"], registeredCheckouts: ["/Users/dev/app"], platform: "darwin" as const, home: "/Users/dev" };
    expect(doctorFolders(input)).toEqual([...setAsideRoots(input), { path: "/Users/dev/.Trash", role: "trash" }]);
    const trashConfigured = { ...input, configuredRoots: ["/Users/dev/.Trash"] };
    const folders = doctorFolders(trashConfigured);
    expect(folders.filter((folder) => folder.path === "/Users/dev/.Trash")).toEqual([{ path: "/Users/dev/.Trash", role: "configured" }]);
  });
});

describe("what the doctor says of each folder", () => {
  const folders: DoctorFolder[] = [
    { path: "/r/clear", role: "configured" },
    { path: "/r/flagged", role: "checkout" },
    { path: "/r/absent", role: "cache" },
    { path: "/r/link", role: "agent_data" },
    { path: "/r/unreadable", role: "checkout" },
    { path: "/Users/dev/.Trash", role: "trash" },
  ];

  test("one find per folder that is there, each naming its folder; never one for a folder that is absent, a link, or could not be read", async () => {
    const { readers, calls } = fakeReaders({
      lstat: {
        "/r/clear": stat("dir"),
        "/r/flagged": stat("dir"),
        "/r/link": stat("link"),
        "/r/unreadable": systemError("EACCES"),
        "/Users/dev/.Trash": stat("dir"),
      },
      flags: { "/r/flagged": { answer: "flagged" } },
    });
    const report = await readDoctor(folders, readers);
    expect(calls.lstat).toEqual(folders.map((folder) => folder.path));
    expect(calls.flags).toEqual([
      { paths: ["/r/clear"], timeoutMs: 5_000 },
      { paths: ["/r/flagged"], timeoutMs: 5_000 },
      { paths: ["/Users/dev/.Trash"], timeoutMs: 5_000 },
    ]);
    expect(calls.open).toEqual([]);
    expect(calls.stockTrashAcl).toEqual([]);
    expect(report).toEqual({
      platform: "darwin",
      folders: [
        { path: "/r/clear", role: "configured", answer: "clear" },
        { path: "/r/flagged", role: "checkout", answer: "flagged" },
        { path: "/r/absent", role: "cache", answer: "absent" },
        { path: "/r/link", role: "agent_data", answer: "could_not_tell", why: "it is a symbolic link, which the doctor does not follow" },
        { path: "/r/unreadable", role: "checkout", answer: "could_not_tell", why: "its own attributes could not be read: permission was denied (EACCES)" },
        { path: "/Users/dev/.Trash", role: "trash", answer: "clear" },
      ],
    });
  });

  test("a refused Trash read, with no Full Disk Access, says it could not tell and why, and never guesses", async () => {
    const trash: DoctorFolder = { path: "/Users/dev/.Trash", role: "trash" };
    // macOS refuses the attributes themselves.
    const refusedAttributes = fakeReaders({ lstat: { [trash.path]: systemError("EPERM") } });
    const first = await readDoctor([trash], refusedAttributes.readers);
    expect(first.folders[0]).toEqual({
      ...trash,
      answer: "could_not_tell",
      why: "its own attributes could not be read: macOS refused it (EPERM, operation not permitted). macOS lets an app read the Trash and other protected folders only with Full Disk Access, or, for Desktop, Documents and Downloads, with Files and Folders access",
    });
    expect(refusedAttributes.calls.flags).toEqual([]);
    // find stops at once with no answer, and opening the folder, reading nothing in it, is refused.
    const refusedFind = fakeReaders({ lstat: { [trash.path]: stat("dir") }, flags: { [trash.path]: { answer: null } }, open: { [trash.path]: systemError("EPERM") } });
    const second = await readDoctor([trash], refusedFind.readers);
    expect(second.folders[0]).toEqual({
      ...trash,
      answer: "could_not_tell",
      why: "/usr/bin/find could not read it, and opening it failed: macOS refused it (EPERM, operation not permitted). macOS lets an app read the Trash and other protected folders only with Full Disk Access, or, for Desktop, Documents and Downloads, with Files and Folders access",
    });
    expect(refusedFind.calls.open).toEqual([trash.path]);
    // find stops at once, and the folder opens: the cause is said as not known.
    const unknown = fakeReaders({ lstat: { [trash.path]: stat("dir") }, flags: { [trash.path]: { answer: null } } });
    expect((await readDoctor([trash], unknown.readers)).folders[0]!.why).toBe("/usr/bin/find stopped with an error, and the folder opens, so the cause is not known");
    // A plain file is never handed to find or opened as a folder: its own attributes say it can stop the runner (F3).
    const file = fakeReaders({ lstat: { [trash.path]: stat("file") }, flags: { [trash.path]: { answer: null } } });
    expect((await readDoctor([trash], file.readers)).folders[0]).toEqual({ ...trash, answer: "can_stop", why: "it is a file, not a folder, so nothing can be set aside in it" });
    expect(file.calls.flags).toEqual([]);
    expect(file.calls.open).toEqual([]);
  });

  test("the open runs nothing in a non-interactive or daemon call path", async () => {
    // A script, or anything else without a person at a terminal: find's early stop is said as not known, and nothing opens.
    const trash: DoctorFolder = { path: "/Users/dev/.Trash", role: "trash" };
    const script = fakeReaders({ interactive: false, lstat: { [trash.path]: stat("dir") }, flags: { [trash.path]: { answer: null } }, open: { [trash.path]: systemError("EPERM") } });
    expect((await readDoctor([trash], script.readers)).folders[0]).toEqual({
      ...trash,
      answer: "could_not_tell",
      why: "/usr/bin/find stopped with an error, and the cause is not known: run seorak reclaim doctor at a terminal to see whether the system refuses the folder",
    });
    expect(script.calls.open).toEqual([]);
    // A person is at a terminal only when stdin and stdout both are one; this test's own streams are not.
    expect(defaultDoctorReaders({ stdin: { isTTY: true }, stdout: { isTTY: true } }).interactive).toBe(true);
    expect(defaultDoctorReaders({ stdin: { isTTY: true }, stdout: { isTTY: false } }).interactive).toBe(false);
    expect(defaultDoctorReaders({ stdin: {}, stdout: { isTTY: true } }).interactive).toBe(false);
    expect(defaultDoctorReaders().interactive).toBe(process.stdin.isTTY === true && process.stdout.isTTY === true);

    // No daemon reaches the doctor: walked from the same roots as the actions-boundary gate's rule A (the daemon, which
    // serves the plane; the machine daemon, which scans; and the projection worker the daemon starts), through every
    // import, export-from and literal import() but types alone.
    const names = reachedFrom(["daemon.ts", "machine-daemon.ts", "local-projection-worker.ts"], { dynamic: true });
    expect(names).not.toContain("reclaim-doctor.ts");
    expect(names).not.toContain("reclaim-cli.ts");
    expect(names).not.toContain("cli.ts");
    // The walk is real: it reaches the scanner and the classifier the daemons run.
    expect(names).toEqual(expect.arrayContaining(["daemon.ts", "machine-daemon.ts", "resources/scanner.ts", "resources/classifier.ts"]));
  });

  test("seorak status, and every command but reclaim, loads none of the runner's modules: reclaim loads them when it runs (F4)", () => {
    // cli.ts and the module each command loads when it is run, with their static imports, never a literal import() they
    // await later. `seorak local dashboard` awaits the plane.
    const commands = [...readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8").matchAll(/import\("\.\/([^"]+)"\)/g)].map(([, module]) => module!);
    expect(commands).toEqual(expect.arrayContaining(["status.ts", "cli/setup.ts", "cli/local.ts", "reclaim-cli.ts"]));
    const others = commands.filter((module) => module !== "reclaim-cli.ts");
    const loaded = reachedFrom(["cli.ts", ...others, "local-plane.ts"], { dynamic: false });
    expect(loaded).not.toContain("reclaim-cli.ts");
    expect(loaded).not.toContain("reclaim-doctor.ts");
    // Of actions/, only the read side the Footprint and the queue read, which the commands loaded before the doctor (the
    // audit's files are read through audit-files.ts): no remove.ts, and no module of the runner's.
    expect(loaded.filter((name) => name.startsWith("actions/")).sort()).toEqual([
      "actions/audit-files.ts",
      "actions/drained.ts",
      "actions/inbox.ts",
      // Each row's last outcome, read through audit-files.ts alone (served-outcome.test.ts pins its imports).
      "actions/last-outcome.ts",
      "actions/regular-file.ts",
      "actions/request.ts",
    ]);
    expect(loaded).toEqual(expect.arrayContaining(["cli.ts", "launchd.ts", "local-resource-queries.ts"]));
    // The reclaim case still reaches the doctor, through its import().
    expect(reachedFrom(["cli.ts"], { dynamic: true })).toEqual(expect.arrayContaining(["reclaim-cli.ts", "reclaim-doctor.ts", "actions/remove.ts"]));
  });

  test("a root that is not a folder, or that this user cannot write in, can stop the runner, said from its own attributes alone (F3)", async () => {
    const at = (name: string): DoctorFolder => ({ path: `/r/${name}`, role: "checkout" });
    const cases: Array<[string, Stats, string | null]> = [
      ["file", stat("file"), "it is a file, not a folder, so nothing can be set aside in it"],
      ["fifo", stat("fifo"), "it is a FIFO, not a folder, so nothing can be set aside in it"],
      // Setting an item aside renames it within the folder, which needs write and search on the folder.
      ["mine-555", stat("dir", { mode: 0o555 }), "its mode 555 and owner uid 501 do not let this user (uid 501) write in it, which setting an item aside needs"],
      ["mine-600", stat("dir", { mode: 0o600 }), "its mode 600 and owner uid 501 do not let this user (uid 501) write in it, which setting an item aside needs"],
      ["mine-700", stat("dir", { mode: 0o700 }), null],
      // The owner's bits alone count for the owner, even where the group's or others' would allow it.
      ["mine-077", stat("dir", { mode: 0o077 }), "its mode 077 and owner uid 501 do not let this user (uid 501) write in it, which setting an item aside needs"],
      // Another owner: the group's bits when this user is in its group, else others'.
      ["group-775", stat("dir", { mode: 0o775, uid: 502, gid: 12 }), null],
      ["group-755", stat("dir", { mode: 0o755, uid: 502, gid: 12 }), "its mode 755 and owner uid 502 do not let this user (uid 501) write in it, which setting an item aside needs"],
      ["other-757", stat("dir", { mode: 0o757, uid: 502, gid: 99 }), null],
      ["other-775", stat("dir", { mode: 0o775, uid: 502, gid: 99 }), "its mode 775 and owner uid 502 do not let this user (uid 501) write in it, which setting an item aside needs"],
    ];
    const { readers, calls } = fakeReaders({ lstat: Object.fromEntries(cases.map(([name, seen]) => [at(name).path, seen])) });
    const report = await readDoctor(cases.map(([name]) => at(name)), readers);
    for (const [name, , why] of cases) {
      const line = report.folders.find((row) => row.path === at(name).path);
      expect(line, name).toEqual(why === null ? { ...at(name), answer: "clear" } : { ...at(name), answer: "can_stop", why });
    }
    // find reads only the folders this user can write in; nothing is opened.
    expect(calls.flags.map((call) => call.paths[0])).toEqual(["/r/mine-700", "/r/group-775", "/r/other-757"]);
    expect(calls.open).toEqual([]);
    expect(calls.stockTrashAcl).toEqual([]);
    expect(doctorExitCode(report)).toBe(1);
    expect(doctorJson(report).clear).toBe(false);
    // Root writes past any mode, though never past a flag: its folders go to find.
    const root = fakeReaders({ uid: 0, lstat: { "/r/mine-555": stat("dir", { mode: 0o555, uid: 501 }) } });
    expect((await readDoctor([at("mine-555")], root.readers)).folders[0]).toEqual({ ...at("mine-555"), answer: "clear" });
  });

  test("a find that ran out of its 5 s is said so, and the folder is not opened", async () => {
    const folder: DoctorFolder = { path: "/r/slow", role: "checkout" };
    const slow = fakeReaders({ lstat: { [folder.path]: stat("dir") }, flags: { [folder.path]: { answer: null, tookMs: 5_000 } } });
    expect((await readDoctor([folder], slow.readers)).folders[0]).toEqual({ ...folder, answer: "could_not_tell", why: "/usr/bin/find gave no whole answer within 5 s" });
    expect(slow.calls.open).toEqual([]);
  });

  test("off macOS it reads nothing and says macOS only", async () => {
    const { readers, calls } = fakeReaders({ platform: "linux" });
    const report = await readDoctor(folders, readers);
    expect(report).toEqual({ platform: "other", folders: [] });
    expect(calls).toEqual({ lstat: [], flags: [], stockTrashAcl: [], open: [] });
    expect(formatDoctor(report)).toBe("seorak reclaim doctor: macOS only. The flags and ACLs it reads are macOS's, so nothing was read.\n");
    expect(doctorExitCode(report)).toBe(1);
  });

  test("the Trash ACL follow-up runs only for role trash after readFlags flags it, and clears only when proven stock-ACL-only", async () => {
    const trash: DoctorFolder = { path: "/Users/dev/.Trash", role: "trash" };
    // Flagged Trash with stock ACL only -> clear, exit 0, json clear: true.
    const stock = fakeReaders({
      lstat: { [trash.path]: stat("dir") },
      flags: { [trash.path]: { answer: "flagged" } },
      stockTrashAcl: { [trash.path]: true },
    });
    const stockReport = await readDoctor([trash], stock.readers);
    expect(stockReport.folders).toEqual([{ path: trash.path, role: "trash", answer: "clear" }]);
    expect(doctorExitCode(stockReport)).toBe(0);
    expect(doctorJson(stockReport)).toEqual({ platform: "darwin", clear: true, folders: [{ path: trash.path, role: "trash", answer: "clear" }] });
    expect(stock.calls.stockTrashAcl).toEqual([{ path: trash.path, timeoutMs: 5_000 }]);

    // Flagged Trash where follow-up cannot prove stock-ACL-only -> stays flagged, exit 1, no why.
    const other = fakeReaders({
      lstat: { [trash.path]: stat("dir") },
      flags: { [trash.path]: { answer: "flagged" } },
      stockTrashAcl: { [trash.path]: false },
    });
    const otherReport = await readDoctor([trash], other.readers);
    expect(otherReport.folders).toEqual([{ path: trash.path, role: "trash", answer: "flagged" }]);
    expect(doctorExitCode(otherReport)).toBe(1);
    expect(doctorJson(otherReport).clear).toBe(false);
    expect(other.calls.stockTrashAcl).toEqual([{ path: trash.path, timeoutMs: 5_000 }]);

    // Non-trash roles (including a configured root pointing at ~/.Trash) NEVER run the Trash ACL follow-up.
    const nonTrash: DoctorFolder[] = [
      { path: "/r/temp", role: "configured" },
      { path: "/Users/dev/.Trash", role: "configured" },
      { path: "/r/checkout", role: "checkout" },
      { path: "/r/cache", role: "cache" },
      { path: "/r/agent", role: "agent_data" },
    ];
    const flaggedNonTrash = fakeReaders({
      lstat: Object.fromEntries(nonTrash.map((folder) => [folder.path, stat("dir")])),
      flags: Object.fromEntries(nonTrash.map((folder) => [folder.path, { answer: "flagged" as const }])),
      stockTrashAcl: Object.fromEntries(nonTrash.map((folder) => [folder.path, true])),
    });
    const nonTrashReport = await readDoctor(nonTrash, flaggedNonTrash.readers);
    expect(nonTrashReport.folders).toEqual(nonTrash.map((folder) => ({ ...folder, answer: "flagged" })));
    expect(flaggedNonTrash.calls.stockTrashAcl).toEqual([]);

    // Trash with clear, absent, can_stop, or could_not_tell NEVER runs the Trash ACL follow-up.
    const skippedCases: Array<{
      name: string;
      lstat?: Stats | undefined | NodeJS.ErrnoException;
      flags?: { answer: "clear" | "flagged" | null; tookMs?: number };
    }> = [
      { name: "clear", lstat: stat("dir"), flags: { answer: "clear" } },
      { name: "absent", lstat: undefined },
      { name: "can_stop file", lstat: stat("file") },
      { name: "can_stop mode", lstat: stat("dir", { mode: 0o500 }) },
      { name: "could_not_tell symlink", lstat: stat("link") },
      { name: "could_not_tell lstat error", lstat: systemError("EPERM") },
      { name: "could_not_tell readFlags null", lstat: stat("dir"), flags: { answer: null } },
    ];
    for (const item of skippedCases) {
      const check = fakeReaders({
        lstat: { [trash.path]: item.lstat },
        flags: item.flags === undefined ? {} : { [trash.path]: item.flags },
        stockTrashAcl: { [trash.path]: true },
      });
      await readDoctor([trash], check.readers);
      expect(check.calls.stockTrashAcl, item.name).toEqual([]);
    }
  });

  test("parseStockTrashAclOnly accepts only a real directory whose sole ACL entry is the stock macOS Trash entry", () => {
    const trash = "/Users/dev/.Trash";
    expect(LS).toBe("/bin/ls");
    expect(STOCK_TRASH_ACL).toBe(" 0: group:everyone deny delete");

    // Accepted forms: ACL-only (+), xattr + ACL (@), setgid/sticky bits, and paths with spaces.
    expect(parseStockTrashAclOnly(`drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash)).toBe(true);
    expect(parseStockTrashAclOnly(`drwx------@ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash)).toBe(true);
    expect(parseStockTrashAclOnly(`drwxr-sr-t+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash)).toBe(true);
    const spaced = "/Users/Alice Smith/.Trash";
    expect(parseStockTrashAclOnly(`drwx------@ 2 alice  Domain Users  64 Dec 15 10:00 ${spaced}\n 0: group:everyone deny delete\n`, spaced)).toBe(true);

    // Every fail-closed rejection case.
    const rejected: Array<[string, string, string]> = [
      ["second ACL entry", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n 1: group:everyone deny add_file\n`, trash],
      ["second benign ACL entry", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n 1: user:dev allow read\n`, trash],
      ["deny add_file", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny add_file\n`, trash],
      ["deny add_subdirectory", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny add_subdirectory\n`, trash],
      ["combined permissions", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete,add_file\n`, trash],
      ["inheritance flag", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete,file_inherit\n`, trash],
      ["inherited entry", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone inherited deny delete\n`, trash],
      ["allow instead of deny", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone allow delete\n`, trash],
      ["different principal", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: user:dev deny delete\n`, trash],
      ["wrong index", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 1: group:everyone deny delete\n`, trash],
      ["missing leading space on ACL", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n0: group:everyone deny delete\n`, trash],
      ["trailing space on ACL", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete \n`, trash],
      ["CRLF line ending", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\r\n 0: group:everyone deny delete\r\n`, trash],
      ["zero ACL lines", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n`, trash],
      ["symlink with arrow", `lrwx------+ 1 dev  staff  6 Dec 15 10:00 ${trash} -> /tmp/x\n 0: group:everyone deny delete\n`, trash],
      ["symlink without arrow", `lrwx------+ 1 dev  staff  6 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash],
      ["regular file", `-rw-r--r--+ 1 dev  staff  0 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash],
      ["FIFO", `prwx------+ 1 dev  staff  0 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash],
      ["missing + or @ indicator", `drwx------  5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash],
      ["mismatched path", `drwx------+ 5 dev  staff  160 Dec 15 10:00 /Users/other/.Trash\n 0: group:everyone deny delete\n`, trash],
      ["path suffix without preceding space", `drwx------+ 5 dev  staff  160 Dec 15 10:00 /x${trash}\n 0: group:everyone deny delete\n`, trash],
      ["missing trailing newline", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete`, trash],
      ["empty stdout", "", trash],
      ["extra total header", `total 0\ndrwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, trash],
      ["extra trailing blank line", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n\n`, trash],
      ["relative path", `drwx------+ 5 dev  staff  160 Dec 15 10:00 .Trash\n 0: group:everyone deny delete\n`, ".Trash"],
      ["newline injection in path", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`, `${trash}\n 0: group:everyone deny delete`],
      ["CR in path", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\r\n 0: group:everyone deny delete\n`, `${trash}\r`],
      ["NUL in path", `drwx------+ 5 dev  staff  160 Dec 15 10:00 ${trash}\0\n 0: group:everyone deny delete\n`, `${trash}\0`],
    ];
    for (const [label, stdout, path] of rejected) {
      expect(parseStockTrashAclOnly(stdout, path), label).toBe(false);
    }
  });

  test("BSD_FLAG_PRIMARIES matches FLAG_PRIMARIES without -acl, and isStockTrashAclOnly fails closed on BSD flags, errors, and budget exhaustion", async () => {
    expect(FLAG_PRIMARIES).toEqual(["(", "-acl", "-o", ...BSD_FLAG_PRIMARIES.slice(1, -1), ")"]);
    expect(await readBsdFlags([], 1_000)).toBeNull();
    expect(await readBsdFlags(["relative/.Trash"], 1_000)).toBeNull();

    const trash = "/Users/dev/.Trash";
    const stockStdout = `drwx------@ 5 dev  staff  160 Dec 15 10:00 ${trash}\n 0: group:everyone deny delete\n`;

    // Happy path: BSD flags clear, remaining budget passed to readLs, stock ACL matches.
    let now = 100;
    const seenLs: Array<{ path: string; timeoutMs: number }> = [];
    const ok = await isStockTrashAclOnly(trash, 5_000, {
      clock: () => now,
      readBsdFlags: async (paths, timeoutMs) => {
        expect(paths).toEqual([trash]);
        expect(timeoutMs).toBe(5_000);
        now += 125.7;
        return "clear";
      },
      readLs: async (path, timeoutMs) => {
        seenLs.push({ path, timeoutMs });
        return { status: 0, stdout: stockStdout };
      },
    });
    expect(ok).toBe(true);
    expect(seenLs).toEqual([{ path: trash, timeoutMs: 4_874 }]);

    // BSD flag present -> false without calling ls.
    const lsCalled: string[] = [];
    expect(
      await isStockTrashAclOnly(trash, 5_000, {
        clock: () => 0,
        readBsdFlags: async () => "flagged",
        readLs: async (path) => {
          lsCalled.push(path);
          return { status: 0, stdout: stockStdout };
        },
      }),
    ).toBe(false);
    expect(lsCalled).toEqual([]);

    // readBsdFlags returned null (error/timeout) -> false without calling ls.
    expect(
      await isStockTrashAclOnly(trash, 5_000, {
        clock: () => 0,
        readBsdFlags: async () => null,
        readLs: async (path) => {
          lsCalled.push(path);
          return { status: 0, stdout: stockStdout };
        },
      }),
    ).toBe(false);
    expect(lsCalled).toEqual([]);

    // Budget exhausted during readBsdFlags -> false without calling ls.
    let exhaustedClock = 0;
    expect(
      await isStockTrashAclOnly(trash, 500, {
        clock: () => exhaustedClock,
        readBsdFlags: async () => {
          exhaustedClock += 500;
          return "clear";
        },
        readLs: async (path) => {
          lsCalled.push(path);
          return { status: 0, stdout: stockStdout };
        },
      }),
    ).toBe(false);
    expect(lsCalled).toEqual([]);

    // ls returned null (timeout/spawn error/overflow) or non-zero exit -> false.
    expect(
      await isStockTrashAclOnly(trash, 5_000, {
        clock: () => 0,
        readBsdFlags: async () => "clear",
        readLs: async () => null,
      }),
    ).toBe(false);
    expect(
      await isStockTrashAclOnly(trash, 5_000, {
        clock: () => 0,
        readBsdFlags: async () => "clear",
        readLs: async () => ({ status: 1, stdout: stockStdout }),
      }),
    ).toBe(false);

    // Unsafe path or non-positive timeout fails closed before spawning anything.
    const bsdCalled: string[] = [];
    for (const [badPath, badTimeout] of [
      ["relative/.Trash", 5_000],
      [`${trash}\n`, 5_000],
      [trash, 0],
      [trash, Number.NaN],
    ] as const) {
      expect(
        await isStockTrashAclOnly(badPath, badTimeout, {
          clock: () => 0,
          readBsdFlags: async (paths) => {
            bsdCalled.push(...paths);
            return "clear";
          },
          readLs: async () => ({ status: 0, stdout: stockStdout }),
        }),
      ).toBe(false);
    }
    expect(bsdCalled).toEqual([]);
  });

  test("it exits 0 only when every folder that is there is clear", () => {
    const line = (answer: "clear" | "flagged" | "can_stop" | "could_not_tell" | "absent") => ({ path: `/r/${answer}`, role: "checkout" as const, answer });
    const report = (...answers: Array<"clear" | "flagged" | "can_stop" | "could_not_tell" | "absent">): DoctorReport => ({ platform: "darwin", folders: answers.map(line) });
    expect(doctorExitCode(report())).toBe(0);
    expect(doctorExitCode(report("clear", "absent", "clear"))).toBe(0);
    expect(doctorExitCode(report("clear", "flagged"))).toBe(1);
    expect(doctorExitCode(report("absent", "could_not_tell"))).toBe(1);
    expect(doctorExitCode(report("clear", "can_stop"))).toBe(1);
    expect(doctorJson(report("clear", "absent")).clear).toBe(true);
    expect(doctorJson(report("flagged")).clear).toBe(false);
  });

  test("the terminal shows every answer and why, how to see a flag, and nothing that changes one", () => {
    const text = formatDoctor({
      platform: "darwin",
      folders: [
        { path: "/r/a", role: "configured", answer: "clear" },
        { path: "/r/b", role: "checkout", answer: "flagged" },
        { path: "/r/c", role: "cache", answer: "absent" },
        { path: "/r/d", role: "checkout", answer: "can_stop", why: "it is a file, not a folder, so nothing can be set aside in it" },
        { path: "/Users/dev/.Trash", role: "trash", answer: "could_not_tell", why: "the reason" },
      ],
    });
    const lines = text.split("\n");
    expect(lines.find((row) => row.includes("/r/a"))).toMatch(/^ {2}clear +temp root +\/r\/a$/);
    expect(lines.find((row) => row.includes("/r/b"))).toMatch(/^ {2}flagged +checkout +\/r\/b$/);
    expect(lines.find((row) => row.includes("/r/c"))).toMatch(/^ {2}absent +cache folder +\/r\/c$/);
    const d = lines.findIndex((row) => row.includes("/r/d"));
    expect(lines[d]).toMatch(/^ {2}can stop +checkout +\/r\/d$/);
    expect(lines[d + 1]).toMatch(/^ +it is a file, not a folder, so nothing can be set aside in it$/);
    // What it read is said as read: a flag or ACL can stop the runner, never would; only the Trash's stock ACL is read.
    expect(lines[0]).toBe("seorak reclaim doctor: what can stop the runner on each folder it sets items aside in, and on the Trash");
    expect(text).not.toContain("would");
    expect(text).toContain(
      "flagged: the folder carries uchg, uappnd, schg, sappnd or restricted, or an ACL (for the Trash, macOS's stock group:everyone deny delete entry alone counts as clear, since it does not stop moving items in; other folders' ACL entries are not read).",
    );
    expect(text).toContain("can stop: it is not a folder, or its mode and owner do not let you write in it.");
    const trash = lines.findIndex((row) => row.includes("/Users/dev/.Trash"));
    expect(lines[trash]).toMatch(/^ {2}could not tell +Trash +\/Users\/dev\/\.Trash$/);
    expect(lines[trash + 1]).toMatch(/^ +the reason$/);
    expect(text).toContain("To see which flag or ACL a folder carries: ls -lOde <path>");
    expect(text).toContain("Nothing was changed.");
    // Seorak never changes a flag or an ACL, so the remedy never names a way to.
    expect(text).not.toMatch(/chflags|chmod|nouchg|xattr/);
  });
});

describe.skipIf(!onDarwin)("the doctor on real folders", () => {
  let base = "";
  const flagged: string[] = [];
  const acled: string[] = [];
  const locked: string[] = [];
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "reclaim-doctor-")));
  });
  afterEach(() => {
    // Flags, ACLs and modes off first, or the temp dir cannot be removed.
    try {
      for (const path of flagged.splice(0)) if (existsSync(path)) execFileSync("/usr/bin/chflags", ["nouchg,nouappnd,nohidden", path]);
      for (const path of acled.splice(0)) if (existsSync(path)) execFileSync("/bin/chmod", ["-N", path]);
      for (const path of locked.splice(0)) if (existsSync(path)) chmodSync(path, 0o700);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  const folder = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  test("a folder with uchg and one with an ACL are flagged, a plain one is clear, and a link and an absent folder are never handed to find", async () => {
    const plain = folder("plain");
    const uchg = folder("uchg");
    const acl = folder("acl");
    try {
      execFileSync("/usr/bin/chflags", ["uchg", uchg]);
      flagged.push(uchg);
      execFileSync("/bin/chmod", ["+a", "everyone deny delete", acl]);
      acled.push(acl);
      const link = join(base, "link");
      symlinkSync(uchg, link);
      const asked: string[] = [];
      const readers: DoctorReaders = {
        ...defaultDoctorReaders(),
        readFlags: async (paths, timeoutMs) => {
          asked.push(...paths);
          return readFlags(paths, timeoutMs);
        },
      };
      const report = await readDoctor(
        [plain, uchg, acl, link, join(base, "absent")].map((path) => ({ path, role: "checkout" as const })),
        readers,
      );
      expect(report.folders.map((line) => [line.path, line.answer])).toEqual([
        [plain, "clear"],
        [uchg, "flagged"],
        [acl, "flagged"],
        [link, "could_not_tell"],
        [join(base, "absent"), "absent"],
      ]);
      expect(asked).toEqual([plain, uchg, acl]);
    } finally {
      execFileSync("/usr/bin/chflags", ["nouchg", uchg]);
      execFileSync("/bin/chmod", ["-N", acl]);
    }
  });

  test("the open follows no link and opens nothing but a folder (F1)", () => {
    const dir = folder("dir");
    symlinkSync(dir, join(base, "link"));
    writeFileSync(join(base, "file"), "x");
    const { open } = defaultDoctorReaders({ stdin: { isTTY: true }, stdout: { isTTY: true } });
    expect(() => open(dir)).not.toThrow();
    // Without O_NOFOLLOW the link would open its folder; without O_DIRECTORY the file would open.
    expect(() => open(join(base, "link"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
    expect(() => open(join(base, "file"))).toThrow(expect.objectContaining({ code: "ENOTDIR" }));
  });

  test("a folder at mode 555 can stop the runner, said from its mode and owner, and find never reads it (F3)", async () => {
    const shut = folder("shut");
    chmodSync(shut, 0o555);
    locked.push(shut);
    const asked: string[] = [];
    const readers: DoctorReaders = {
      ...defaultDoctorReaders(),
      readFlags: async (paths, timeoutMs) => {
        asked.push(...paths);
        return readFlags(paths, timeoutMs);
      },
    };
    const uid = process.getuid!();
    expect((await readDoctor([{ path: shut, role: "checkout" }], readers)).folders[0]).toEqual({
      path: shut,
      role: "checkout",
      answer: "can_stop",
      why: `its mode 555 and owner uid ${uid} do not let this user (uid ${uid}) write in it, which setting an item aside needs`,
    });
    expect(asked).toEqual([]);
  });

  test("a folder whose own attributes cannot be read says it could not tell, with the system's reason", async () => {
    const above = folder("closed");
    const inside = folder("closed/inside");
    try {
      chmodSync(above, 0o000);
      locked.push(above);
      const report = await readDoctor([{ path: inside, role: "checkout" }], defaultDoctorReaders());
      expect(report.folders[0]).toEqual({ path: inside, role: "checkout", answer: "could_not_tell", why: "its own attributes could not be read: permission was denied (EACCES)" });
    } finally {
      chmodSync(above, 0o700);
    }
  });

  test("Trash with only macOS's stock everyone deny delete ACL is clear, including with an xattr, benign hidden flag, spaces in path, or a flagged item inside", async () => {
    const stockTrash = folder("trash-stock");
    const xattrTrash = folder("trash-xattr");
    const hiddenTrash = folder("trash-hidden");
    const spacedTrash = folder("with space/.Trash");
    const childFile = join(stockTrash, "locked-inside.txt");
    writeFileSync(childFile, "inside");

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", stockTrash]);
    acled.push(stockTrash);
    execFileSync("/usr/bin/chflags", ["uchg", childFile]);
    flagged.push(childFile);

    execFileSync("/usr/bin/xattr", ["-w", "com.seorak.test", "1", xattrTrash]);
    execFileSync("/bin/chmod", ["+a", "everyone deny delete", xattrTrash]);
    acled.push(xattrTrash);

    execFileSync("/usr/bin/chflags", ["hidden", hiddenTrash]);
    flagged.push(hiddenTrash);
    execFileSync("/bin/chmod", ["+a", "everyone deny delete", hiddenTrash]);
    acled.push(hiddenTrash);

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", spacedTrash]);
    acled.push(spacedTrash);

    const report = await readDoctor(
      [stockTrash, xattrTrash, hiddenTrash, spacedTrash].map((path) => ({ path, role: "trash" as const })),
      defaultDoctorReaders(),
    );
    expect(report.folders).toEqual([
      { path: stockTrash, role: "trash", answer: "clear" },
      { path: xattrTrash, role: "trash", answer: "clear" },
      { path: hiddenTrash, role: "trash", answer: "clear" },
      { path: spacedTrash, role: "trash", answer: "clear" },
    ]);
    expect(doctorExitCode(report)).toBe(0);
  });

  test("Trash with a blocking BSD flag or any non-stock or additional ACL stays flagged, and non-trash roles with the stock ACL stay flagged", async () => {
    const uchgAndStock = folder("trash-uchg-stock");
    const uappndAndStock = folder("trash-uappnd-stock");
    const twoAcls = folder("trash-two-acls");
    const denyAddFile = folder("trash-deny-add-file");
    const denyAddSubdir = folder("trash-deny-add-subdir");
    const inheritAcl = folder("trash-inherit");
    const nonTrashStock = folder("non-trash-stock");

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", uchgAndStock]);
    acled.push(uchgAndStock);
    execFileSync("/usr/bin/chflags", ["uchg", uchgAndStock]);
    flagged.push(uchgAndStock);

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", uappndAndStock]);
    acled.push(uappndAndStock);
    execFileSync("/usr/bin/chflags", ["uappnd", uappndAndStock]);
    flagged.push(uappndAndStock);

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", twoAcls]);
    execFileSync("/bin/chmod", ["+a", "everyone deny add_file", twoAcls]);
    acled.push(twoAcls);

    execFileSync("/bin/chmod", ["+a", "everyone deny add_file", denyAddFile]);
    acled.push(denyAddFile);

    execFileSync("/bin/chmod", ["+a", "everyone deny add_subdirectory", denyAddSubdir]);
    acled.push(denyAddSubdir);

    execFileSync("/bin/chmod", ["+a", "everyone deny delete,file_inherit", inheritAcl]);
    acled.push(inheritAcl);

    execFileSync("/bin/chmod", ["+a", "everyone deny delete", nonTrashStock]);
    acled.push(nonTrashStock);

    const targets: DoctorFolder[] = [
      { path: uchgAndStock, role: "trash" },
      { path: uappndAndStock, role: "trash" },
      { path: twoAcls, role: "trash" },
      { path: denyAddFile, role: "trash" },
      { path: denyAddSubdir, role: "trash" },
      { path: inheritAcl, role: "trash" },
      { path: nonTrashStock, role: "configured" },
      { path: nonTrashStock, role: "checkout" },
      { path: nonTrashStock, role: "cache" },
      { path: nonTrashStock, role: "agent_data" },
    ];
    const report = await readDoctor(targets, defaultDoctorReaders());
    expect(report.folders).toEqual(targets.map((target) => ({ ...target, answer: "flagged" })));
    expect(doctorExitCode(report)).toBe(1);

    // Direct real-folder checks on isStockTrashAclOnly (symlink fails closed) and readBsdFlags (ignores ACL, catches uchg).
    const symlinkToStock = join(base, "trash-symlink");
    symlinkSync(nonTrashStock, symlinkToStock);
    expect(await isStockTrashAclOnly(symlinkToStock, 5_000)).toBe(false);
    expect(await readBsdFlags([nonTrashStock], 5_000)).toBe("clear");
    expect(await readBsdFlags([uchgAndStock], 5_000)).toBe("flagged");
  });
});

describe.skipIf(!onDarwin)("seorak reclaim doctor", () => {
  let base = "";
  let home = "";
  let state = "";
  let temp = "";
  let checkout = "";
  const flagged: string[] = [];
  const acled: string[] = [];
  const locked: string[] = [];
  let out: string[] = [];
  let err: string[] = [];
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "reclaim-doctor-cli-")));
    home = join(base, "home");
    state = join(base, "state");
    temp = join(base, "tmp");
    checkout = join(base, "checkout");
    for (const path of [join(home, ".Trash"), state, temp, checkout]) mkdirSync(path, { recursive: true });
    writeFileSync(join(state, "repos.json"), JSON.stringify({ repo1: { toplevel: checkout } }));
    writeFileSync(join(checkout, "file.txt"), "kept");
    // TMPDIR names the temp folder through a link, so only its real path, the runner's own rule, is the temp root.
    symlinkSync(temp, join(base, "tmp-link"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("SEORAK_DIR", state);
    vi.stubEnv("TMPDIR", join(base, "tmp-link"));
    out = [];
    err = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      err.push(String(chunk));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    try {
      for (const path of flagged.splice(0)) if (existsSync(path)) execFileSync("/usr/bin/chflags", ["nouchg", path]);
      for (const path of acled.splice(0)) if (existsSync(path)) execFileSync("/bin/chmod", ["-N", path]);
      for (const path of locked.splice(0)) if (existsSync(path)) chmodSync(path, 0o700);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  /** Every name under `root` with its size, mode and modification time, so any write, create or narrowing shows. */
  function snapshot(root: string): string[] {
    const rows: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        const seen = lstatSync(path);
        rows.push(`${path} ${seen.size} ${seen.mode.toString(8)} ${seen.mtimeMs}`);
        if (seen.isDirectory()) walk(path);
      }
    };
    const top = lstatSync(root);
    rows.push(`${root} ${top.mode.toString(8)} ${top.mtimeMs}`);
    walk(root);
    return rows;
  }

  test("reads the temp root, the registered checkout, the catalog's folders and the Trash, exits 0 when all are clear, and changes nothing", async () => {
    const before = snapshot(base);
    expect(await run(["reclaim", "doctor", "--json"])).toBe(0);
    expect(snapshot(base)).toEqual(before);
    const printed = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    expect(printed.platform).toBe("darwin");
    expect(printed.clear).toBe(true);
    const expected = doctorFolders({ configuredRoots: [temp], registeredCheckouts: [checkout], platform: "darwin", home });
    expect(printed.folders.map(({ path, role }) => ({ path, role }))).toEqual(expected);
    const answerOf = (path: string) => printed.folders.find((line) => line.path === path)?.answer;
    expect(answerOf(temp)).toBe("clear");
    expect(answerOf(checkout)).toBe("clear");
    expect(answerOf(join(home, ".Trash"))).toBe("clear");
    // Every catalog folder is under the temp HOME, where none exists.
    for (const line of printed.folders.filter((row) => row.role === "cache" || row.role === "agent_data")) {
      expect(line.path.startsWith(`${home}/`)).toBe(true);
      expect(line.answer).toBe("absent");
    }
    expect(err).toEqual([]);
  });

  test("a flagged checkout makes it exit 1 and is named, and the terminal text says how to see it", async () => {
    execFileSync("/usr/bin/chflags", ["uchg", checkout]);
    flagged.push(checkout);
    expect(await run(["reclaim", "doctor"])).toBe(1);
    const text = out.join("");
    expect(text.split("\n").find((row) => row.endsWith(checkout))).toMatch(/^ {2}flagged +checkout +/);
    expect(text).toContain("ls -lOde <path>");
  });

  test("a Trash with macOS's stock everyone deny delete ACL exits 0 and changes nothing, while an extra ACL still exits 1", async () => {
    const trash = join(home, ".Trash");
    execFileSync("/bin/chmod", ["+a", "everyone deny delete", trash]);
    acled.push(trash);
    const before = snapshot(base);
    expect(await run(["reclaim", "doctor", "--json"])).toBe(0);
    expect(snapshot(base)).toEqual(before);
    const clearReport = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    expect(clearReport.clear).toBe(true);
    expect(clearReport.folders.find((line) => line.role === "trash")).toEqual({ path: trash, role: "trash", answer: "clear" });

    execFileSync("/bin/chmod", ["+a", "everyone deny add_file", trash]);
    out = [];
    expect(await run(["reclaim", "doctor", "--json"])).toBe(1);
    const flaggedReport = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    expect(flaggedReport.clear).toBe(false);
    expect(flaggedReport.folders.find((line) => line.role === "trash")).toEqual({ path: trash, role: "trash", answer: "flagged" });
  });

  test("a state folder that is not there is not made, and a Trash that is not there is said absent", async () => {
    rmSync(state, { recursive: true });
    rmSync(join(home, ".Trash"), { recursive: true });
    expect(await run(["reclaim", "doctor", "--json"])).toBe(0);
    expect(existsSync(state)).toBe(false);
    expect(existsSync(join(home, ".Trash"))).toBe(false);
    const printed = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    expect(printed.folders.find((line) => line.role === "trash")).toEqual({ path: join(home, ".Trash"), role: "trash", answer: "absent" });
    expect(printed.folders.some((line) => line.role === "checkout")).toBe(false);
  });

  test("from a script it opens nothing, and says in --json why it could not tell (F1)", async () => {
    // find is refused the folder, and the folder is this user's at mode 755: an ACL denying search does both. (At mode 000
    // its mode alone would say it can stop the runner, before find, as the next test shows.)
    execFileSync("/bin/chmod", ["+a", "everyone deny search", checkout]);
    acled.push(checkout);
    expect(process.stdin.isTTY === true && process.stdout.isTTY === true).toBe(false);
    expect(await run(["reclaim", "doctor", "--json"])).toBe(1);
    const printed = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    // A forced terminal would open the folder, which opens, and say so instead.
    expect(printed.folders.find((line) => line.path === checkout)).toEqual({
      path: checkout,
      role: "checkout",
      answer: "could_not_tell",
      why: "/usr/bin/find stopped with an error, and the cause is not known: run seorak reclaim doctor at a terminal to see whether the system refuses the folder",
    });
    expect(printed.clear).toBe(false);
  });

  test("a checkout at mode 000, a plain file at the Trash and a FIFO at a checkout can each stop the runner, and make it exit 1 (F3)", async () => {
    const uid = process.getuid!();
    chmodSync(checkout, 0o000);
    locked.push(checkout);
    rmSync(join(home, ".Trash"), { recursive: true });
    writeFileSync(join(home, ".Trash"), "not a folder");
    expect(await run(["reclaim", "doctor", "--json"])).toBe(1);
    const first = JSON.parse(out.join("")) as ReturnType<typeof doctorJson>;
    expect(first.folders.find((line) => line.path === checkout)).toEqual({
      path: checkout,
      role: "checkout",
      answer: "can_stop",
      why: `its mode 000 and owner uid ${uid} do not let this user (uid ${uid}) write in it, which setting an item aside needs`,
    });
    expect(first.folders.find((line) => line.role === "trash")).toEqual({ path: join(home, ".Trash"), role: "trash", answer: "can_stop", why: "it is a file, not a folder, so nothing can be set aside in it" });
    expect(first.clear).toBe(false);

    // A FIFO where the checkout was: never handed to find, so nothing waits on it.
    chmodSync(checkout, 0o700);
    rmSync(checkout, { recursive: true });
    execFileSync("/usr/bin/mkfifo", [checkout]);
    out = [];
    expect(await run(["reclaim", "doctor"])).toBe(1);
    const text = out.join("");
    const row = text.split("\n").findIndex((line) => line.endsWith(checkout));
    expect(text.split("\n")[row]).toMatch(/^ {2}can stop +checkout +/);
    expect(text.split("\n")[row + 1]).toMatch(/^ +it is a FIFO, not a folder, so nothing can be set aside in it$/);
  });

  test("refuses an unknown command, flag or argument, and is in the help", async () => {
    expect(await run(["reclaim", "sweep"])).toBe(1);
    expect(await run(["reclaim", "doctor", "--fix"])).toBe(1);
    expect(await run(["reclaim", "doctor", "--json=yes"])).toBe(1);
    expect(await run(["reclaim", "doctor", "extra"])).toBe(1);
    expect(err).toEqual([
      "✘ unknown reclaim command: sweep. Supported: plan, clean, trash, remove-worktree, clear-lock, doctor, log, run\n",
      "✘ unknown reclaim doctor flag: --fix\n",
      "✘ --json does not take a value\n",
      "✘ unexpected reclaim doctor argument: extra\n",
    ]);
    expect(out).toEqual([]);
    const help = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await run(["help"])).toBe(0);
    const helpText = String(help.mock.calls[0]?.[0]);
    expect(helpText).toContain("seorak reclaim doctor [--json]");
    expect(helpText).toMatch(/seorak reclaim doctor \[--json\] +what can stop a removal on each folder/);
    expect(helpText).toContain("seorak reclaim [plan] [--project LABEL|REF] [--kind KIND] [--json]");
    expect(helpText).toMatch(/\[--kind KIND\] \[--json\]\n +what can be fixed, as the footprint shows it; takes and removes nothing\n/);
    expect(helpText).toContain("seorak reclaim clean|trash|remove-worktree|clear-lock <rsc_...> [--ack <reason>,...]");
    expect(helpText.indexOf("seorak reclaim clean|trash|remove-worktree|clear-lock")).toBeGreaterThan(
      helpText.indexOf("seorak reclaim [plan]"),
    );
    expect(helpText.indexOf("seorak reclaim clean|trash|remove-worktree|clear-lock")).toBeLessThan(
      helpText.indexOf("seorak reclaim run"),
    );
    expect(helpText).toContain("seorak reclaim run [--dry-run] [--max items=N,bytes=SIZE,time=DURATION] [--json]");
    expect(helpText).toMatch(/seorak reclaim log \[--json\] +what each run did, newest first/);
  });

  test("a bare seorak reclaim is plan, which takes and removes nothing and says nothing is measured yet", async () => {
    const before = snapshot(base);
    expect(await run(["reclaim"])).toBe(0);
    expect(out.join("")).toBe("seorak reclaim plan: what can be fixed, as the footprint shows it; takes and removes nothing\n\nNot measured yet.\n");
    expect(snapshot(base)).toEqual(before);
  });
});
