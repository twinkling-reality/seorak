/**
 * The audit's rotation (audit.ts `rotateAuditIfDue`) and its read side
 * (audit-files.ts): the rotated names, the run-start rename that never
 * replaces, the crash window between its two steps, and the reads that take
 * every audit file through the same checks. Everything happens in a sandbox
 * the test removes.
 *
 * `node:fs` is wrapped so a test can act between two of rotation's own calls
 * (a file swapped in right after the link) or report another device for one
 * name: no race and no second volume is needed. Unhooked, every call is the
 * real one.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rotateAuditIfDue, tightenRotatedAudits } from "../src/actions/audit.ts";
import { AUDIT_ROTATE_BYTES, forEachAuditLine, listRotatedAudits, readAuditTails, readRotatedAudits } from "../src/actions/audit-files.ts";
import { AUDIT_TAIL_BYTES, readTail } from "../src/actions/drained.ts";
import { actionAuditPath, actionsDirectory, ROTATED_AUDIT_NAME, rotatedAuditName } from "../src/paths.ts";
import { sandbox, type Sandbox } from "./fixtures/actions/sandbox.ts";

const hooks = vi.hoisted(() => ({
  /** Runs once, right after the next real `linkSync`. */
  afterLink: null as ((from: string, to: string) => void) | null,
  /** What to add to the device `lstatSync` reports for a path; null for the real one. */
  lstatDevice: null as ((path: string) => bigint | null) | null,
  /** Runs right after `openSync` returns a descriptor for a string path. */
  onOpen: null as ((path: string, fd: number) => void) | null,
  /** Runs right before `readSync` reads from a descriptor. */
  beforeRead: null as ((fd: number) => void) | null,
  /** Runs right after `closeSync` closes a descriptor. */
  afterClose: null as ((fd: number) => void) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: ((from: string, to: string) => {
      actual.linkSync(from, to);
      const after = hooks.afterLink;
      hooks.afterLink = null;
      after?.(from, to);
    }) as typeof actual.linkSync,
    lstatSync: ((path: string, options?: object) => {
      const stats = (actual.lstatSync as (at: string, given?: object) => unknown)(path, options) as Record<string, unknown> | undefined;
      const add = hooks.lstatDevice?.(path) ?? null;
      if (add === null || stats === undefined || typeof stats.dev !== "bigint") return stats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { dev: stats.dev + add });
    }) as typeof actual.lstatSync,
    openSync: ((path: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      const fd = (actual.openSync as (...args: unknown[]) => number)(path, ...rest);
      if (typeof path === "string") hooks.onOpen?.(path, fd);
      return fd;
    }) as typeof actual.openSync,
    readSync: ((fd: number, ...rest: unknown[]) => {
      hooks.beforeRead?.(fd);
      return (actual.readSync as (...args: unknown[]) => number)(fd, ...rest);
    }) as typeof actual.readSync,
    closeSync: ((fd: number) => {
      actual.closeSync(fd);
      hooks.afterClose?.(fd);
    }) as typeof actual.closeSync,
  };
});

let sb: Sandbox;
beforeEach(() => {
  sb = sandbox();
  mkdirSync(actionsDirectory(sb.seorak), { mode: 0o700 });
});
afterEach(() => {
  hooks.afterLink = null;
  hooks.lstatDevice = null;
  hooks.onOpen = null;
  hooks.beforeRead = null;
  hooks.afterClose = null;
  sb.restore();
});

const uid = process.getuid!();
const AT = new Date("2026-12-10T06:15:42.123Z");
const STAMP = "20261210T061542Z";
const folder = () => actionsDirectory(sb.seorak);
const current = () => actionAuditPath(sb.seorak);
const rotated = (suffix = 0, at = AT) => join(folder(), rotatedAuditName(at, suffix));
const names = () => readdirSync(folder()).sort();

/** An audit file of exactly `bytes`, made sparse so a 4 MiB one costs nothing, then its text at the end. */
function auditOf(path: string, bytes: number, text = ""): void {
  writeFileSync(path, "", { mode: 0o600 });
  truncateSync(path, bytes - Buffer.byteLength(text));
  if (text !== "") writeFileSync(path, text, { flag: "a" });
}

const lines = (...values: string[]) => values.map((value) => `${value}\n`).join("");

function visited(): string[] | false {
  const seen: string[] = [];
  return forEachAuditLine(sb.seorak, uid, (line) => seen.push(line)) ? seen : false;
}

describe("the rotated names", () => {
  it("stamp the UTC second, take a suffix from 1 to 9, and match one pattern that nothing else does", () => {
    expect(rotatedAuditName(AT)).toBe(`audit-${STAMP}.jsonl`);
    expect(rotatedAuditName(AT, 1)).toBe(`audit-${STAMP}-1.jsonl`);
    expect(rotatedAuditName(AT, 9)).toBe(`audit-${STAMP}-9.jsonl`);
    for (const suffix of [0, 1, 9]) expect(ROTATED_AUDIT_NAME.test(rotatedAuditName(AT, suffix))).toBe(true);
    // A name no reader would take is never made: a suffix past 9, a year past 9999, an instant that is none.
    expect(() => rotatedAuditName(AT, 10)).toThrow(RangeError);
    expect(() => rotatedAuditName(new Date(Date.UTC(10_000, 0, 1)))).toThrow(RangeError);
    expect(() => rotatedAuditName(new Date(Number.NaN))).toThrow(RangeError);
    for (const other of ["audit.jsonl", "remainders.jsonl", `audit-${STAMP}-0.jsonl`, `audit-${STAMP}-10.jsonl`, `audit-${STAMP}.jsonl.next`, `audit-20261210T0615Z.jsonl`, `x-audit-${STAMP}.jsonl`]) {
      expect(ROTATED_AUDIT_NAME.test(other)).toBe(false);
    }
  });

  it("are listed oldest first by stamp, then by suffix, and only names that are a real instant", () => {
    const earlier = new Date(AT.getTime() - 60_000);
    for (const name of [rotatedAuditName(AT, 2), rotatedAuditName(AT), rotatedAuditName(earlier), rotatedAuditName(AT, 1), "audit-20261340T000000Z.jsonl", "audit-20260230T000000Z.jsonl", "audit.jsonl", "notes.txt"]) {
      writeFileSync(join(folder(), name), "", { mode: 0o600 });
    }
    const listed = listRotatedAudits(folder());
    expect(listed.map((entry) => entry.name)).toEqual([rotatedAuditName(earlier), rotatedAuditName(AT), rotatedAuditName(AT, 1), rotatedAuditName(AT, 2)]);
    expect(listed.map((entry) => entry.endMs)).toEqual([Math.floor(earlier.getTime() / 1_000) * 1_000, ...Array(3).fill(Math.floor(AT.getTime() / 1_000) * 1_000)]);
    expect(listRotatedAudits(join(folder(), "absent"))).toEqual([]);
  });

  it("say when the folder cannot be listed, as null, where the list that stands for none gives none (U7c R2)", () => {
    writeFileSync(rotated(), "", { mode: 0o600 });
    expect(readRotatedAudits(folder())!.map((entry) => entry.name)).toEqual([rotatedAuditName(AT)]);
    rmSync(rotated());
    expect(readRotatedAudits(folder())).toEqual([]);
    expect(readRotatedAudits(join(folder(), "absent"))).toBeNull();
    writeFileSync(rotated(), "", { mode: 0o600 });
    chmodSync(folder(), 0o300);
    try {
      expect(readRotatedAudits(folder())).toBeNull();
      expect(listRotatedAudits(folder())).toEqual([]);
    } finally {
      chmodSync(folder(), 0o700);
    }
  });
});

describe("rotation at run start", () => {
  it(`renames a file of ${AUDIT_ROTATE_BYTES} bytes or more aside, keeping its data and mode, and leaves a smaller one`, () => {
    expect(AUDIT_ROTATE_BYTES).toBe(4 * 1024 * 1024);
    expect(AUDIT_ROTATE_BYTES).toBe(AUDIT_TAIL_BYTES);
    auditOf(current(), AUDIT_ROTATE_BYTES - 1, lines("{\"last\":1}"));
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("not_due");
    expect(names()).toEqual(["audit.jsonl"]);

    writeFileSync(current(), lines("{\"last\":2}"), { flag: "a" });
    const before = lstatSync(current());
    expect(before.size).toBeGreaterThanOrEqual(AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("rotated");
    expect(names()).toEqual([`audit-${STAMP}.jsonl`]);
    const after = lstatSync(rotated());
    expect([after.ino, after.size, after.nlink, after.mode & 0o777]).toEqual([before.ino, before.size, 1, 0o600]);
    expect(readFileSync(rotated(), "utf8").endsWith(lines("{\"last\":1}", "{\"last\":2}"))).toBe(true);
  });

  it("rotates a file of exactly that size", () => {
    auditOf(current(), AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("rotated");
    expect(names()).toEqual([`audit-${STAMP}.jsonl`]);
  });

  it("does nothing when there is no audit yet, or it is a link, a folder, a FIFO or another user's", () => {
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("not_due");
    const real = join(sb.root, "elsewhere.jsonl");
    auditOf(real, AUDIT_ROTATE_BYTES);
    symlinkSync(real, current());
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("not_due");
    expect(names()).toEqual(["audit.jsonl"]);
    expect(lstatSync(real).nlink).toBe(1);
    rmSync(current());
    mkdirSync(current());
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("not_due");
    rmSync(current(), { recursive: true });
    execFileSync("/usr/bin/mkfifo", [current()]);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("not_due");
    rmSync(current());
    auditOf(current(), AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid + 1, AT)).toBe("not_due");
    expect(names()).toEqual(["audit.jsonl"]);
  });

  it("takes the next suffix when a name is taken, and never replaces a rotated file", () => {
    writeFileSync(rotated(), "first\n", { mode: 0o600 });
    writeFileSync(rotated(1), "second\n", { mode: 0o600 });
    auditOf(current(), AUDIT_ROTATE_BYTES, lines("{\"run\":3}"));
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("rotated");
    expect(names()).toEqual([`audit-${STAMP}-1.jsonl`, `audit-${STAMP}-2.jsonl`, `audit-${STAMP}.jsonl`]);
    expect(readFileSync(rotated(), "utf8")).toBe("first\n");
    expect(readFileSync(rotated(1), "utf8")).toBe("second\n");
    expect(lstatSync(rotated(2)).size).toBe(AUDIT_ROTATE_BYTES);
  });

  it("takes suffix 9 when the bare name and 1 to 8 are taken", () => {
    for (let suffix = 0; suffix <= 8; suffix += 1) writeFileSync(rotated(suffix), `taken ${suffix}\n`, { mode: 0o600 });
    auditOf(current(), AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("rotated");
    expect(lstatSync(rotated(9)).size).toBe(AUDIT_ROTATE_BYTES);
    for (let suffix = 0; suffix <= 8; suffix += 1) expect(readFileSync(rotated(suffix), "utf8")).toBe(`taken ${suffix}\n`);
  });

  it("gives up past suffix 9 and leaves every file as it was", () => {
    for (let suffix = 0; suffix <= 9; suffix += 1) writeFileSync(rotated(suffix), `taken ${suffix}\n`, { mode: 0o600 });
    auditOf(current(), AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("failed");
    expect(lstatSync(current())).toMatchObject({ size: AUDIT_ROTATE_BYTES, nlink: 1 });
    for (let suffix = 0; suffix <= 9; suffix += 1) expect(readFileSync(rotated(suffix), "utf8")).toBe(`taken ${suffix}\n`);
    // A folder or a link in a rotated name's place is taken too, and kept.
    rmSync(rotated(3));
    mkdirSync(rotated(3));
    rmSync(rotated(4));
    symlinkSync(join(sb.root, "nowhere"), rotated(4));
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("failed");
    expect(lstatSync(rotated(3)).isDirectory()).toBe(true);
    expect(lstatSync(rotated(4)).isSymbolicLink()).toBe(true);
  });

  it("gives up on an instant it cannot stamp, changing nothing", () => {
    auditOf(current(), AUDIT_ROTATE_BYTES);
    expect(rotateAuditIfDue(current(), uid, new Date(Number.NaN))).toBe("failed");
    expect(names()).toEqual(["audit.jsonl"]);
  });

  it("finishes a rotation a crash left between its two steps, whatever the size, when a rotated name holds the same file", () => {
    auditOf(current(), 100, lines("{\"run\":1}"));
    linkSync(current(), rotated(0, new Date(AT.getTime() - 3_600_000)));
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("finished");
    expect(names()).toEqual([rotatedAuditName(new Date(AT.getTime() - 3_600_000))]);
    expect(readFileSync(join(folder(), names()[0]!), "utf8").endsWith(lines("{\"run\":1}"))).toBe(true);
  });

  it("leaves a file group or others may write as it is, past the size or in the crash window, for the run's own check to tighten first (F1)", () => {
    auditOf(current(), AUDIT_ROTATE_BYTES, `\n${lines("{\"run\":1}")}`);
    for (const mode of [0o620, 0o602, 0o622, 0o660]) {
      chmodSync(current(), mode);
      expect(rotateAuditIfDue(current(), uid, AT), mode.toString(8)).toBe("left");
      expect(names()).toEqual(["audit.jsonl"]);
      expect(lstatSync(current()).nlink).toBe(1);
      expect(lstatSync(current()).mode & 0o777).toBe(mode);
    }
    // Only the write bits every reader refuses hold it: one group or others may only read rotates, and every reader takes it.
    chmodSync(current(), 0o644);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("rotated");
    expect(visited()).toEqual(["{\"run\":1}"]);

    // A crash left the file under two names: a loose mode leaves both, and once it is tight the rotation finishes.
    rmSync(rotated());
    auditOf(current(), 100, lines("{\"run\":2}"));
    const twin = rotated(0, new Date(AT.getTime() - 3_600_000));
    linkSync(current(), twin);
    chmodSync(current(), 0o620);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(lstatSync(current()).nlink).toBe(2);
    chmodSync(current(), 0o600);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("finished");
    expect(names()).toEqual([rotatedAuditName(new Date(AT.getTime() - 3_600_000))]);
  });

  it("unlinks no file swapped in at the old name between the link and the unlink: the new one keeps its data (F2, r8)", () => {
    auditOf(current(), AUDIT_ROTATE_BYTES);
    const movedAway = join(sb.root, "moved-away.jsonl");
    hooks.afterLink = (from) => {
      renameSync(from, movedAway);
      writeFileSync(from, "Z\n", { mode: 0o600 });
    };
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(readFileSync(current(), "utf8")).toBe("Z\n");
    // The file rotation looked at keeps both its names, the rotated one and where it was moved.
    expect(lstatSync(rotated()).nlink).toBe(2);
    expect(lstatSync(movedAway).ino).toBe(lstatSync(rotated()).ino);
  });

  it("finishes no crash-window rotation when the rotated name holds the same inode on another device (F2, r10)", () => {
    auditOf(current(), 100, lines("{\"run\":1}"));
    const twin = rotated(0, new Date(AT.getTime() - 3_600_000));
    linkSync(current(), twin);
    hooks.lstatDevice = (path) => (path === twin ? 1n : null);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(lstatSync(current()).nlink).toBe(2);
    expect(names()).toEqual([rotatedAuditName(new Date(AT.getTime() - 3_600_000)), "audit.jsonl"]);
  });

  it("leaves both names when the other name is not a rotated file of the same data, and appends as before", () => {
    auditOf(current(), AUDIT_ROTATE_BYTES);
    const elsewhere = join(folder(), "kept-by-hand.jsonl");
    linkSync(current(), elsewhere);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(names()).toEqual(["audit.jsonl", "kept-by-hand.jsonl"]);
    expect(lstatSync(current()).nlink).toBe(2);

    // A rotated name beside it that is another file is no proof either.
    rmSync(elsewhere);
    writeFileSync(rotated(), "other\n", { mode: 0o600 });
    linkSync(current(), join(sb.root, "outside.jsonl"));
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(lstatSync(current()).nlink).toBe(2);
    expect(readFileSync(rotated(), "utf8")).toBe("other\n");

    // Three names on one file is not the crash window: nothing is unlinked.
    linkSync(current(), rotated(1));
    expect(lstatSync(current()).nlink).toBe(3);
    expect(rotateAuditIfDue(current(), uid, AT)).toBe("left");
    expect(lstatSync(current()).nlink).toBe(3);
  });

  it("tightens owned rotated audits through O_NOFOLLOW and fails soft on symlinks, FIFOs, folders, and foreign files (R1)", () => {
    const loose1 = rotated(0);
    const loose2 = rotated(1);
    const alreadyTight = rotated(2);
    const nonRotated = join(folder(), "notes.jsonl");
    const linkTarget = join(sb.root, "outside-target.jsonl");

    writeFileSync(loose1, lines("r1"), { mode: 0o600 });
    chmodSync(loose1, 0o620);
    writeFileSync(loose2, lines("r2"), { mode: 0o600 });
    chmodSync(loose2, 0o644);
    writeFileSync(alreadyTight, lines("r3"), { mode: 0o600 });
    writeFileSync(nonRotated, "keep-mode\n", { mode: 0o600 });
    chmodSync(nonRotated, 0o620);
    writeFileSync(linkTarget, "outside\n", { mode: 0o600 });
    chmodSync(linkTarget, 0o644);

    // Symlink, FIFO, and directory under rotated audit names must fail soft and remain untouched.
    symlinkSync(linkTarget, rotated(3));
    execFileSync("/usr/bin/mkfifo", [rotated(4)]);
    mkdirSync(rotated(5));

    const opened: number[] = [];
    const closed: number[] = [];
    hooks.onOpen = (_path, fd) => opened.push(fd);
    hooks.afterClose = (fd) => closed.push(fd);

    // Foreign uid must tighten nothing.
    expect(tightenRotatedAudits(current(), uid + 1)).toBe(0);
    expect(lstatSync(loose1).mode & 0o777).toBe(0o620);
    expect(lstatSync(loose2).mode & 0o777).toBe(0o644);
    expect(closed).toEqual(opened);

    opened.length = 0;
    closed.length = 0;
    expect(tightenRotatedAudits(current(), uid)).toBe(2);
    expect(lstatSync(loose1).mode & 0o777).toBe(0o600);
    expect(lstatSync(loose2).mode & 0o777).toBe(0o600);
    expect(lstatSync(alreadyTight).mode & 0o777).toBe(0o600);
    expect(lstatSync(nonRotated).mode & 0o777).toBe(0o620);
    expect(lstatSync(linkTarget).mode & 0o777).toBe(0o644);
    expect(lstatSync(rotated(3)).isSymbolicLink()).toBe(true);
    expect(lstatSync(rotated(5)).isDirectory()).toBe(true);
    expect(closed).toEqual(opened);

    // Second pass is a no-op once every owned rotated file is 0600.
    expect(tightenRotatedAudits(current(), uid)).toBe(0);
    expect(visited()).toEqual(["r1", "r2", "r3"]);
  });
});

describe("every audit file is read through the same checks", () => {
  it("streams the rotated files oldest first, then the current one", () => {
    const earlier = new Date(AT.getTime() - 3_600_000);
    writeFileSync(rotated(1), lines("b1"), { mode: 0o600 });
    writeFileSync(rotated(0, earlier), lines("a1", "a2"), { mode: 0o600 });
    writeFileSync(rotated(), lines("b0"), { mode: 0o600 });
    writeFileSync(current(), lines("c1"), { mode: 0o600 });
    expect(visited()).toEqual(["a1", "a2", "b0", "b1", "c1"]);
    rmSync(current());
    expect(visited()).toEqual(["a1", "a2", "b0", "b1"]);
  });

  it("drops a line over 64 KiB and the current file's unfinished last line, and keeps the lines around them", () => {
    writeFileSync(rotated(), `${lines("r1", "x".repeat(64 * 1024 + 1), "r2")}r-cut`, { mode: 0o600 });
    writeFileSync(current(), `${lines("c1", "y".repeat(200 * 1024), "c2")}c-cut`, { mode: 0o600 });
    expect(visited()).toEqual(["r1", "r2", "c1", "c2"]);
  });

  it("gives a line of exactly 64 KiB, and no empty line", () => {
    const exact = "e".repeat(64 * 1024);
    writeFileSync(current(), `\n${lines("c1")}\n${lines(exact, "c2")}`, { mode: 0o600 });
    expect(visited()).toEqual(["c1", exact, "c2"]);
  });

  it("reads one file once when a crash left it under two names", () => {
    writeFileSync(current(), lines("once"), { mode: 0o600 });
    linkSync(current(), rotated());
    expect(visited()).toEqual(["once"]);
    expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, AT.getTime() - 86_400_000)).toEqual(["once"]);
  });

  it("reads nothing from a link, FIFO, folder, another user's or a group-writable file under any audit name, and still reads the rest", () => {
    const real = join(sb.root, "elsewhere.jsonl");
    writeFileSync(real, lines("linked"), { mode: 0o600 });
    symlinkSync(real, rotated(1));
    execFileSync("/usr/bin/mkfifo", [rotated(2)]);
    mkdirSync(rotated(3));
    writeFileSync(rotated(4), lines("shared"), { mode: 0o600 });
    chmodSync(rotated(4), 0o620);
    writeFileSync(rotated(), lines("kept"), { mode: 0o600 });
    symlinkSync(real, current());
    expect(visited()).toEqual(["kept"]);
    expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, AT.getTime() - 86_400_000)).toEqual(["kept"]);
    expect(forEachAuditLine(sb.seorak, uid + 1, () => {
      throw new Error("another user's files are never read");
    })).toBe(true);
  });

  it("reads nothing, and says so, when the actions folder cannot be listed, though the current file opens by name (U7c R2)", () => {
    writeFileSync(rotated(), lines("r1"), { mode: 0o600 });
    writeFileSync(current(), lines("c1"), { mode: 0o600 });
    chmodSync(folder(), 0o300);
    try {
      expect(visited()).toBe(false);
    } finally {
      chmodSync(folder(), 0o700);
    }
    expect(visited()).toEqual(["r1", "c1"]);

    // Execute-only (0100): audit.jsonl still opens by name, while readdirSync fails EACCES.
    // Non-strict readAuditTails must open current first (THE ORDER), close its fd, and return null.
    if (process.getuid?.() !== 0) {
      const opened: number[] = [];
      const closed: number[] = [];
      hooks.onOpen = (path, fd) => {
        if (path === current()) opened.push(fd);
      };
      hooks.afterClose = (fd) => {
        if (opened.includes(fd)) closed.push(fd);
      };
      chmodSync(folder(), 0o100);
      try {
        expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, AT.getTime() - 86_400_000)).toBeNull();
      } finally {
        chmodSync(folder(), 0o700);
        hooks.onOpen = null;
        hooks.afterClose = null;
      }
      expect(opened).toHaveLength(1);
      expect(closed).toEqual(opened);
      expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, AT.getTime() - 86_400_000)).toEqual(["r1", "c1"]);
    }
  });

  it("reads nothing at all when the actions folder is a link or not a folder", () => {
    writeFileSync(rotated(), lines("r"), { mode: 0o600 });
    const moved = join(sb.root, "actions-real");
    execFileSync("/bin/mv", [folder(), moved]);
    symlinkSync(moved, folder());
    expect(visited()).toBe(false);
    expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, 0)).toBeNull();
    rmSync(folder());
    writeFileSync(folder(), "");
    expect(visited()).toBe(false);
    expect(readAuditTails(sb.seorak, uid, AUDIT_TAIL_BYTES, 0)).toBeNull();
  });
});

describe("strict tail reads, for a reader that serves the last of something", () => {
  const HOUR = 3_600_000;
  // Whole-second UTC boundary so exact `endMs === since` matches a rotated filename stamp.
  const since = Math.floor((AT.getTime() - 2 * HOUR) / 1_000) * 1_000;
  const strictTails = (atUid = uid, budget = AUDIT_TAIL_BYTES, dir: string | undefined = sb.seorak) =>
    readAuditTails(dir, atUid, budget, since, { strict: true });

  it("reads the current file and each rotated file in the window in one pass, or empty when none exist", () => {
    expect(strictTails()).toEqual([]);
    const recent = rotated(0, new Date(AT.getTime() - HOUR));
    writeFileSync(recent, lines("r"), { mode: 0o600 });
    expect(strictTails()).toEqual(["r"]);
    writeFileSync(current(), lines("c"), { mode: 0o600 });
    let currentOpens = 0;
    let rotatedOpens = 0;
    hooks.onOpen = (path) => {
      if (path === current()) currentOpens += 1;
      if (path === recent) rotatedOpens += 1;
    };
    expect(strictTails()).toEqual(["r", "c"]);
    expect(currentOpens).toBe(1);
    expect(rotatedOpens).toBe(1);
    hooks.onOpen = null;
    // Owner-owned 0755 folder (non-group/other-writable) passes.
    chmodSync(folder(), 0o755);
    try {
      expect(strictTails()).toEqual(["r", "c"]);
    } finally {
      chmodSync(folder(), 0o700);
    }
    // Crash-window twin inode is still read once.
    rmSync(recent);
    linkSync(current(), recent);
    expect(strictTails()).toEqual(["c"]);
  });

  it("returns null when the current file fails the checks, never falling back to older rotated files", () => {
    const recent = rotated(0, new Date(AT.getTime() - HOUR));
    writeFileSync(recent, lines("r"), { mode: 0o600 });
    writeFileSync(current(), lines("c"), { mode: 0o600 });
    chmodSync(current(), 0o620);
    expect(strictTails()).toBeNull();
    rmSync(current());
    symlinkSync(recent, current());
    expect(strictTails()).toBeNull();
    rmSync(current());
    symlinkSync(join(sb.root, "nowhere.jsonl"), current());
    expect(strictTails()).toBeNull();
    rmSync(current());
    mkdirSync(current());
    expect(strictTails()).toBeNull();
    rmSync(current(), { recursive: true });
    execFileSync("/usr/bin/mkfifo", [current()]);
    expect(strictTails()).toBeNull();
    rmSync(current());
    writeFileSync(current(), lines("c"), { mode: 0o000 });
    try {
      expect(strictTails()).toBeNull();
    } finally {
      chmodSync(current(), 0o600);
    }
    expect(strictTails(uid + 1)).toBeNull();
  });

  it("returns null on readSync EIO on the current or an in-window rotated file, never falling back to stale lines", () => {
    const recent = rotated(0, new Date(AT.getTime() - HOUR));
    writeFileSync(recent, lines("older"), { mode: 0o600 });
    writeFileSync(current(), lines("newer"), { mode: 0o600 });

    let currentFd: number | null = null;
    hooks.onOpen = (path, fd) => {
      currentFd = path === current() ? fd : null;
    };
    hooks.beforeRead = (fd) => {
      if (fd === currentFd) {
        const error = new Error("I/O error") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
    };
    expect(strictTails()).toBeNull();

    // Also fail closed on readSync EIO on an in-window rotated file.
    let rotatedFd: number | null = null;
    hooks.onOpen = (path, fd) => {
      rotatedFd = path === recent ? fd : null;
    };
    hooks.beforeRead = (fd) => {
      if (fd === rotatedFd) {
        const error = new Error("I/O error") as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      }
    };
    expect(strictTails()).toBeNull();
  });

  it("checks every rotated file inside the window even after the byte budget is exhausted, and ignores files at or before sinceMs", () => {
    // At exact boundary `endMs === since` (M05) and before it: bad files are outside the window and ignored.
    const old = rotated(0, new Date(since - HOUR));
    const atBoundary = rotated(0, new Date(since));
    writeFileSync(old, lines("old"), { mode: 0o600 });
    chmodSync(old, 0o602);
    writeFileSync(atBoundary, lines("boundary"), { mode: 0o600 });
    chmodSync(atBoundary, 0o602);
    writeFileSync(current(), lines("current-line"), { mode: 0o600 });
    expect(strictTails()).toEqual(["current-line"]);

    // 1 second inside the window (`endMs > since`): bad file fails closed.
    const justInside = rotated(0, new Date(since + 1_000));
    writeFileSync(justInside, lines("inside"), { mode: 0o600 });
    chmodSync(justInside, 0o620);
    expect(strictTails()).toBeNull();

    // Even when `current` alone exhausts the byte budget, a bad in-window rotated file still returns null.
    const tightBudget = Buffer.byteLength(lines("current-line"));
    expect(strictTails(uid, tightBudget)).toBeNull();

    // Once that in-window rotated file passes checks, the exhausted budget returns only current's tail.
    chmodSync(justInside, 0o600);
    expect(strictTails(uid, tightBudget)).toEqual(["current-line"]);
  });

  it("returns null when the actions folder is absent, a link, not a folder, unlistable, group/other-writable, or foreign-owned", () => {
    // Foreign owner on an empty actions folder still fails closed.
    expect(strictTails(uid + 1)).toBeNull();
    writeFileSync(current(), lines("c"), { mode: 0o600 });
    for (const mode of [0o770, 0o777, 0o720, 0o702]) {
      chmodSync(folder(), mode);
      try {
        expect(strictTails(), mode.toString(8)).toBeNull();
      } finally {
        chmodSync(folder(), 0o700);
      }
    }
    chmodSync(folder(), 0o300);
    try {
      expect(strictTails()).toBeNull();
    } finally {
      chmodSync(folder(), 0o700);
    }
    const moved = join(sb.root, "actions-real");
    renameSync(folder(), moved);
    expect(strictTails()).toBeNull();
    symlinkSync(moved, folder());
    expect(strictTails()).toBeNull();
    rmSync(folder());
    writeFileSync(folder(), "");
    expect(strictTails()).toBeNull();
  });

  it("never throws when directory is undefined and SEORAK_DIR is relative or a symlink", () => {
    const saved = process.env.SEORAK_DIR;
    try {
      process.env.SEORAK_DIR = "relative/seorak-dir";
      expect(readAuditTails(undefined, uid, AUDIT_TAIL_BYTES, since, { strict: true })).toBeNull();
      const linkDir = join(sb.root, "seorak-link");
      symlinkSync(sb.seorak, linkDir);
      process.env.SEORAK_DIR = linkDir;
      expect(readAuditTails(undefined, uid, AUDIT_TAIL_BYTES, since, { strict: true })).toBeNull();
    } finally {
      if (saved === undefined) delete process.env.SEORAK_DIR;
      else process.env.SEORAK_DIR = saved;
    }
  });
});

describe("readTail, one file's tail, for a reader of that file alone", () => {
  it("gives the whole lines of the named file's last bytes, and nothing from the files rotated aside", () => {
    writeFileSync(rotated(), lines("rotated"), { mode: 0o600 });
    writeFileSync(current(), `${lines("one", "two", "three")}cut`, { mode: 0o600 });
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toEqual(["one", "two", "three"]);
    // A tail that starts inside "two" drops it; one that starts exactly at "two" keeps it.
    expect(readTail(current(), uid, Buffer.byteLength(`wo\nthree\ncut`))).toEqual(["three"]);
    expect(readTail(current(), uid, Buffer.byteLength(`two\nthree\ncut`))).toEqual(["two", "three"]);
    expect(readTail(current(), uid, 0)).toEqual([]);
    expect(readTail(rotated(), uid, AUDIT_TAIL_BYTES)).toEqual(["rotated"]);
  });

  it("gives null for a file that is absent, a link, a FIFO, a folder, another user's or group-writable, or whose folder is a link", () => {
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
    const real = join(sb.root, "elsewhere.jsonl");
    writeFileSync(real, lines("linked"), { mode: 0o600 });
    symlinkSync(real, current());
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
    rmSync(current());
    execFileSync("/usr/bin/mkfifo", [current()]);
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
    rmSync(current());
    mkdirSync(current());
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
    rmSync(current(), { recursive: true });
    writeFileSync(current(), lines("mine"), { mode: 0o600 });
    expect(readTail(current(), uid + 1, AUDIT_TAIL_BYTES)).toBeNull();
    chmodSync(current(), 0o620);
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
    chmodSync(current(), 0o600);
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toEqual(["mine"]);
    const moved = join(sb.root, "actions-real");
    execFileSync("/bin/mv", [folder(), moved]);
    symlinkSync(moved, folder());
    expect(readTail(current(), uid, AUDIT_TAIL_BYTES)).toBeNull();
  });
});
