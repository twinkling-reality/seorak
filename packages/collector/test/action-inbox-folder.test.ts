/*
 * The inbox's folders are narrowed to owner-only through a descriptor, never
 * by path: each is opened without following a link, checked on that open
 * descriptor to be a folder this user owns, and narrowed through it. So a
 * link put in a folder's place after it was looked at is refused, and what the
 * link names keeps its mode.
 *
 * The swap is staged at an exact point (right after the look, whether or not
 * it found anything, or right after the open), and another user's ownership as
 * fstat answers it, by replacing node:fs for this file's imports. Every folder is real, in a temp folder this
 * file removes.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, constants, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ActionInboxUnavailableError,
  inspectRunnerFolders,
  listInboxRequests,
  listTakenRequests,
  prepareActionInboxFolder,
  prepareRunnerFolders,
  readActionInbox,
  readInboxRequest,
  readPendingActionRequests,
  readTakenRequest,
  retireTakenRequest,
  takeActionRequest,
  writeActionRequest,
  type ActionRequestFile,
} from "../src/actions/inbox.ts";
import { actionInboxDirectory, actionStagingDirectory, actionTakenDirectory, actionsDirectory } from "../src/paths.ts";

const staged = vi.hoisted(() => ({
  /** Run once, right after the first lstat of `lookedAt`, whether it found anything or not. */
  lookedAt: null as string | null,
  afterLook: null as null | (() => void),
  /** Run once, right after `openedAt` is opened. */
  openedAt: null as string | null,
  afterOpen: null as null | (() => void),
  /** fstat answers that another user owns the folder opened at this path. */
  foreignFolder: null as string | null,
  /** fstat answers that what was opened at this path is a regular file. */
  notFolder: null as string | null,
  /** Opening this path fails with this code. */
  openFails: null as null | { path: string; code: string },
  fchmodFails: false,
  closeFails: false,
  opened: new Map<number, string>(),
  /** Every path an open was asked for, whether or not it opened. */
  tries: [] as string[],
  opens: [] as Array<{ path: string; flags: unknown }>,
  calls: [] as string[],
  /** Every path a folder was to be made at and was there already. */
  existed: [] as string[],
  /** Run once, just before `readdirSync` of this path. */
  readdirAt: null as string | null,
  beforeReaddir: null as null | (() => void),
  /** Run once, just after `readdirSync` of this path returns. */
  afterReaddir: null as null | (() => void),
  /** Run once, just before `renameSync` whose source or destination has this parent dir. */
  renameAt: null as string | null,
  beforeRename: null as null | (() => void),
  /** Run once, just before `unlinkSync` whose parent dir is this path. */
  unlinkAt: null as string | null,
  beforeUnlink: null as null | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const changed = (stats: Stats, change: Partial<Stats>): Stats => Object.assign(Object.create(Object.getPrototypeOf(stats) as object) as Stats, stats, change);
  return {
    ...actual,
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      try {
        return actual.lstatSync(...args) as Stats;
      } finally {
        if (String(args[0]) === staged.lookedAt && staged.afterLook !== null) {
          const swap = staged.afterLook;
          staged.afterLook = null;
          swap();
        }
      }
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      try {
        return actual.mkdirSync(...args);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") staged.existed.push(String(args[0]));
        throw error;
      }
    },
    openSync: (...args: Parameters<typeof actual.openSync>) => {
      const path = String(args[0]);
      staged.tries.push(path);
      if (staged.openFails?.path === path) throw Object.assign(new Error(`${staged.openFails.code}: staged, open '${path}'`), { code: staged.openFails.code });
      const descriptor = actual.openSync(...args);
      staged.opened.set(descriptor, path);
      staged.opens.push({ path, flags: args[1] });
      if (path === staged.openedAt && staged.afterOpen !== null) {
        const swap = staged.afterOpen;
        staged.afterOpen = null;
        swap();
      }
      return descriptor;
    },
    fstatSync: (...args: Parameters<typeof actual.fstatSync>) => {
      const stats = actual.fstatSync(...args) as Stats;
      const path = staged.opened.get(args[0]);
      if (path !== undefined && path === staged.foreignFolder) return changed(stats, { uid: stats.uid + 1 });
      if (path !== undefined && path === staged.notFolder) return changed(stats, { mode: (stats.mode & ~actual.constants.S_IFMT) | actual.constants.S_IFREG });
      return stats;
    },
    chmodSync: (...args: Parameters<typeof actual.chmodSync>) => {
      staged.calls.push(`chmod ${basename(String(args[0]))}`);
      actual.chmodSync(...args);
    },
    fchmodSync: (...args: Parameters<typeof actual.fchmodSync>) => {
      staged.calls.push(`fchmod ${basename(staged.opened.get(args[0]) ?? "?")}`);
      if (staged.fchmodFails) throw Object.assign(new Error("EPERM: operation not permitted, fchmod"), { code: "EPERM" });
      actual.fchmodSync(...args);
    },
    closeSync: (descriptor: number) => {
      actual.closeSync(descriptor);
      staged.opened.delete(descriptor);
      if (staged.closeFails) throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
    },
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => {
      const path = String(args[0]);
      if (path === staged.readdirAt && staged.beforeReaddir !== null) {
        const swap = staged.beforeReaddir;
        staged.beforeReaddir = null;
        swap();
      }
      const entries = actual.readdirSync(...args);
      if (path === staged.readdirAt && staged.afterReaddir !== null) {
        const swap = staged.afterReaddir;
        staged.afterReaddir = null;
        swap();
      }
      return entries;
    },
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      const from = String(args[0]);
      const to = String(args[1]);
      if (
        staged.renameAt !== null &&
        staged.beforeRename !== null &&
        (from.startsWith(`${staged.renameAt}/`) || to.startsWith(`${staged.renameAt}/`))
      ) {
        const swap = staged.beforeRename;
        staged.beforeRename = null;
        swap();
      }
      return actual.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      const path = String(args[0]);
      if (staged.unlinkAt !== null && staged.beforeUnlink !== null && path.startsWith(`${staged.unlinkAt}/`)) {
        const swap = staged.beforeUnlink;
        staged.beforeUnlink = null;
        swap();
      }
      return actual.unlinkSync(...args);
    },
  };
});

const FOLDER_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FOLDERS = {
  actions: actionsDirectory,
  inbox: actionInboxDirectory,
  staging: actionStagingDirectory,
  taken: actionTakenDirectory,
} as const;
type FolderName = keyof typeof FOLDERS;

let sandbox: string;
let dir: string;
let elsewhere: string;
let aside: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "seorak-inbox-folder-"));
  dir = join(sandbox, "collector");
  elsewhere = join(sandbox, "elsewhere");
  aside = join(sandbox, "aside");
  mkdirSync(dir);
  // Someone else's folder, as far as the inbox goes: readable by others, and it must stay so.
  mkdirSync(elsewhere);
  chmodSync(elsewhere, 0o755);
  Object.assign(staged, {
    lookedAt: null,
    afterLook: null,
    openedAt: null,
    afterOpen: null,
    foreignFolder: null,
    notFolder: null,
    openFails: null,
    fchmodFails: false,
    closeFails: false,
    tries: [],
    opens: [],
    calls: [],
    existed: [],
    readdirAt: null,
    beforeReaddir: null,
    afterReaddir: null,
    renameAt: null,
    beforeRename: null,
    unlinkAt: null,
    beforeUnlink: null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  staged.closeFails = false;
  for (const name of Object.keys(FOLDERS) as FolderName[]) {
    // A folder left unreadable by its case cannot be emptied until it is ours to read again.
    if (existsSync(FOLDERS[name](dir))) chmodSync(FOLDERS[name](dir), 0o700);
  }
  rmSync(sandbox, { recursive: true, force: true });
});

const modeOf = (path: string): number => statSync(path).mode & 0o777;
/** Every folder the inbox uses, owner-only, with `name` readable by others so it is one to narrow. */
const folders = (name: FolderName, mode = 0o755): string => {
  for (const each of Object.keys(FOLDERS) as FolderName[]) mkdirSync(FOLDERS[each](dir), { mode: 0o700 });
  chmodSync(FOLDERS[name](dir), mode);
  staged.calls = [];
  return FOLDERS[name](dir);
};
/** The call that prepares `name`: the queue's for its three folders, the runner's for `taken`. */
const prepare = (name: FolderName): void => {
  if (name === "taken") prepareRunnerFolders(dir);
  else readActionInbox(dir, new Date("2026-12-08T00:00:00.000Z"));
};
const refusal = (path: string): string => `${path} is not a folder this collector owns`;
const linkInPlace = (path: string) => () => {
  renameSync(path, aside);
  symlinkSync(elsewhere, path);
};

describe("a link put in a folder's place", () => {
  it.each(["actions", "inbox", "staging", "taken"] as const)("after the %s folder was looked at: refused, and what the link names keeps its mode", (name) => {
    const path = folders(name);
    staged.lookedAt = path;
    staged.afterLook = linkInPlace(path);
    expect(() => prepare(name)).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(staged.afterLook).toBeNull();
    expect(modeOf(elsewhere)).toBe(0o755);
    expect(modeOf(aside)).toBe(0o755);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it.each(["staging", "taken"] as const)("after the %s folder was opened: the folder that was opened is narrowed, and what the link names keeps its mode", (name) => {
    const path = folders(name);
    staged.openedAt = path;
    staged.afterOpen = linkInPlace(path);
    prepare(name);
    expect(staged.afterOpen).toBeNull();
    expect(modeOf(aside)).toBe(0o700);
    expect(modeOf(elsewhere)).toBe(0o755);
    expect(staged.calls).toEqual([`fchmod ${name}`]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("something that is not a folder, there when the folder is looked at", () => {
  it.each(["a link", "a file", "a FIFO"] as const)("refuses %s without opening it, and leaves it as it is", (what) => {
    const path = folders("inbox");
    renameSync(path, aside);
    if (what === "a link") symlinkSync(elsewhere, path);
    else if (what === "a file") writeFileSync(path, "not a folder", { mode: 0o644 });
    else execFileSync("/usr/bin/mkfifo", ["-m", "644", path]);
    staged.calls = [];
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(staged.tries).not.toContain(path);
    expect(modeOf(elsewhere)).toBe(0o755);
    if (what !== "a link") expect(modeOf(path)).toBe(0o644);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("something that is not a folder put in a folder's place after it was looked at", () => {
  it("refuses a FIFO at once, and leaves it as it is", () => {
    const path = folders("inbox");
    staged.lookedAt = path;
    staged.afterLook = () => {
      renameSync(path, aside);
      execFileSync("/usr/bin/mkfifo", ["-m", "644", path]);
    };
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(statSync(path).isFIFO()).toBe(true);
    expect(modeOf(path)).toBe(0o644);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("refuses a file, and leaves it as it is", () => {
    const path = folders("inbox");
    staged.lookedAt = path;
    staged.afterLook = () => {
      renameSync(path, aside);
      writeFileSync(path, "not a folder", { mode: 0o644 });
    };
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(modeOf(path)).toBe(0o644);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("what the open descriptor says", () => {
  it("refuses a folder another user owns, and leaves its mode alone", () => {
    const path = folders("inbox");
    staged.foreignFolder = path;
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("refuses what fstat says is not a folder, and leaves its mode alone", () => {
    const path = folders("inbox");
    staged.notFolder = path;
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("refuses every folder where the platform cannot say who this process runs as", () => {
    const path = folders("actions", 0o700);
    const real = process.getuid;
    (process as { getuid?: unknown }).getuid = undefined;
    try {
      expect(() => prepare("actions")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    } finally {
      (process as { getuid?: unknown }).getuid = real;
    }
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("a folder that was not there when it was looked for", () => {
  it("opens each folder this call made, as it opens one it found", () => {
    prepare("inbox");
    expect(staged.opens).toEqual([actionsDirectory(dir), actionInboxDirectory(dir), actionStagingDirectory(dir)].map((path) => ({ path, flags: FOLDER_FLAGS })));
    staged.opens = [];
    rmSync(actionsDirectory(dir), { recursive: true });
    prepare("taken");
    expect(staged.opens).toEqual([actionsDirectory(dir), actionInboxDirectory(dir), actionTakenDirectory(dir)].map((path) => ({ path, flags: FOLDER_FLAGS })));
    expect(staged.existed).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it.each(["actions", "inbox", "staging", "taken"] as const)("refuses the %s folder this call made when its open descriptor says another user owns it", (name) => {
    const path = FOLDERS[name](dir);
    staged.foreignFolder = path;
    expect(() => prepare(name)).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(statSync(path).isDirectory()).toBe(true);
    expect(staged.existed).toEqual([]);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  /** Another process makes the folder, readable by others, between this call's look and its own attempt to make it. */
  const madeMeanwhile = (name: FolderName): string => {
    const path = FOLDERS[name](dir);
    staged.lookedAt = path;
    staged.afterLook = () => {
      mkdirSync(path);
      chmodSync(path, 0o755);
      staged.calls = [];
    };
    return path;
  };

  it.each(["actions", "inbox", "staging", "taken"] as const)("opens, checks and narrows the %s folder another process made in between", (name) => {
    const path = madeMeanwhile(name);
    prepare(name);
    expect(staged.afterLook).toBeNull();
    expect(staged.existed).toEqual([path]);
    expect(staged.opens.map((open) => open.path)).toContain(path);
    expect(modeOf(path)).toBe(0o700);
    expect(staged.calls).toEqual([`fchmod ${name}`]);
    expect(staged.opened.size).toBe(0);
  });

  it.each(["actions", "inbox", "staging", "taken"] as const)("refuses the %s folder another process made in between when another user owns it, and leaves its mode alone", (name) => {
    const path = madeMeanwhile(name);
    staged.foreignFolder = path;
    expect(() => prepare(name)).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(staged.afterLook).toBeNull();
    expect(staged.existed).toEqual([path]);
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("refuses a link another process put there in between, without opening it, and what the link names keeps its mode", () => {
    const path = actionInboxDirectory(dir);
    staged.lookedAt = path;
    staged.afterLook = () => symlinkSync(elsewhere, path);
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(staged.afterLook).toBeNull();
    expect(staged.existed).toEqual([path]);
    expect(staged.tries).not.toContain(path);
    expect(modeOf(elsewhere)).toBe(0o755);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("opening a folder", () => {
  it("opens each as a folder, without following a link and without waiting", () => {
    folders("inbox", 0o700);
    prepare("inbox");
    expect(staged.opens).toEqual([actionsDirectory(dir), actionInboxDirectory(dir), actionStagingDirectory(dir)].map((path) => ({ path, flags: FOLDER_FLAGS })));
    staged.opens = [];
    prepare("taken");
    expect(staged.opens).toEqual([actionsDirectory(dir), actionInboxDirectory(dir), actionTakenDirectory(dir)].map((path) => ({ path, flags: FOLDER_FLAGS })));
    expect(staged.opened.size).toBe(0);
  });

  it.each(["ELOOP", "EMLINK", "ENOTDIR"])("refuses the folder when the open answers %s: a link or a non-folder is in its place", (code) => {
    const path = folders("inbox");
    staged.openFails = { path, code };
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([]);
  });

  it("cannot prepare a folder whose open fails any other way, and says how", () => {
    const path = folders("inbox");
    staged.openFails = { path, code: "EMFILE" };
    expect(() => prepare("inbox")).toThrow(/^the action inbox cannot be prepared: EMFILE/);
    expect(() => prepare("inbox")).toThrow(ActionInboxUnavailableError);
    expect(() => prepare("taken")).toThrow(/^the runner's folders cannot be prepared: EMFILE/);
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([]);
  });

  it("cannot prepare a folder this user cannot open for reading, and leaves its mode alone", () => {
    const path = folders("staging", 0o300);
    expect(() => prepare("staging")).toThrow(/^the action inbox cannot be prepared: EACCES/);
    expect(modeOf(path)).toBe(0o300);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });
});

describe("narrowing a folder", () => {
  it.each(["755", "750", "705", "701", "710", "777", "550", "570", "450", "505"])("narrows a folder of mode %s to exactly 0700 through its descriptor, never by path", (mode) => {
    const path = folders("inbox", Number.parseInt(mode, 8));
    prepare("inbox");
    expect(modeOf(path)).toBe(0o700);
    expect(staged.calls).toEqual(["fchmod inbox"]);
    expect(staged.opened.size).toBe(0);
  });

  it("narrows a folder others could read only after it was looked at: the open descriptor's mode decides, not the look's", () => {
    const path = folders("inbox", 0o700);
    staged.lookedAt = path;
    staged.afterLook = () => {
      chmodSync(path, 0o755);
      staged.calls = [];
    };
    prepare("inbox");
    expect(staged.afterLook).toBeNull();
    expect(modeOf(path)).toBe(0o700);
    expect(staged.calls).toEqual(["fchmod inbox"]);
    expect(staged.opened.size).toBe(0);
  });

  it("leaves alone a folder made owner-only after it was looked at", () => {
    const path = folders("inbox", 0o755);
    staged.lookedAt = path;
    staged.afterLook = () => {
      chmodSync(path, 0o700);
      staged.calls = [];
    };
    prepare("inbox");
    expect(staged.afterLook).toBeNull();
    expect(modeOf(path)).toBe(0o700);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("leaves owner-only folders alone", () => {
    folders("inbox", 0o700);
    prepare("inbox");
    prepare("taken");
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("makes the folders owner-only when they are absent, with nothing left to narrow", () => {
    prepare("inbox");
    prepare("taken");
    for (const name of Object.keys(FOLDERS) as FolderName[]) expect(modeOf(FOLDERS[name](dir)), name).toBe(0o700);
    expect(staged.calls).toEqual([]);
    expect(staged.opened.size).toBe(0);
  });

  it("cannot prepare a folder that cannot be narrowed, says how and which folder, and closes what it opened", () => {
    const path = folders("inbox");
    staged.fchmodFails = true;
    expect(() => prepare("inbox")).toThrow(new ActionInboxUnavailableError(`the action inbox cannot be prepared: EPERM: operation not permitted, fchmod '${path}'`));
    expect(() => prepare("inbox")).toThrow(ActionInboxUnavailableError);
    expect(() => prepare("taken")).toThrow(new ActionInboxUnavailableError(`the runner's folders cannot be prepared: EPERM: operation not permitted, fchmod '${path}'`));
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual(["fchmod inbox", "fchmod inbox", "fchmod inbox"]);
    expect(staged.opened.size).toBe(0);
  });

  it.each(["actions", "staging", "taken"] as const)("names the %s folder when it is the one that cannot be narrowed", (name) => {
    const path = folders(name);
    staged.fchmodFails = true;
    expect(() => prepare(name)).toThrow(`: EPERM: operation not permitted, fchmod '${path}'`);
    expect(modeOf(path)).toBe(0o755);
    expect(staged.calls).toEqual([`fchmod ${name}`]);
    expect(staged.opened.size).toBe(0);
  });

  it("is not undone by a close that fails", () => {
    const path = folders("inbox");
    staged.closeFails = true;
    prepare("inbox");
    expect(modeOf(path)).toBe(0o700);
    expect(staged.calls).toEqual(["fchmod inbox"]);
  });
});

describe("prepareActionInboxFolder (for seorak setup WatchPaths)", () => {
  it("creates 0700 actions and inbox folders without creating staging or taken", () => {
    prepareActionInboxFolder(dir);
    expect(modeOf(actionsDirectory(dir))).toBe(0o700);
    expect(modeOf(actionInboxDirectory(dir))).toBe(0o700);
    expect(existsSync(actionStagingDirectory(dir))).toBe(false);
    expect(existsSync(actionTakenDirectory(dir))).toBe(false);
    expect(staged.opened.size).toBe(0);
  });

  it("refuses an absent or symlinked state directory", () => {
    const missing = join(sandbox, "missing-state");
    expect(() => prepareActionInboxFolder(missing)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(missing)).toBe(false);

    const linkedState = join(sandbox, "linked-state");
    symlinkSync(elsewhere, linkedState);
    expect(() => prepareActionInboxFolder(linkedState)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, "actions"))).toBe(false);
  });

  it.each(["actions", "inbox"] as const)("refuses a symlinked or non-directory %s folder", (name) => {
    const path = folders(name);
    renameSync(path, aside);
    symlinkSync(elsewhere, path);
    expect(() => prepareActionInboxFolder(dir)).toThrow(new ActionInboxUnavailableError(refusal(path)));
    expect(modeOf(elsewhere)).toBe(0o755);
  });
});

describe("post-check path swaps (U7 inbox by path after the folder check)", () => {
  const NOW = new Date("2026-12-15T12:00:00.000Z");
  const sampleRequest = (suffix = "01"): ActionRequestFile => ({
    version: 1,
    requestRef: `req_${suffix.padStart(32, "0")}`,
    queuedAt: "2026-12-15T11:59:00.000Z",
    expiresAt: "2026-12-15T12:09:00.000Z",
    source: "http",
    action: "clean",
    resourceRef: `rsc_${"a".repeat(32)}`,
    resourceId: `rsc_${"b".repeat(32)}`,
    fingerprint: "f".repeat(64),
    acknowledged: [],
  });

  it("wraps a FIFO or file swapped into inbox before readdirSync as ActionInboxUnavailableError instead of raw ENOTDIR", () => {
    const inbox = folders("inbox", 0o700);
    for (const kind of ["fifo", "file"] as const) {
      staged.readdirAt = inbox;
      staged.beforeReaddir = () => {
        renameSync(inbox, `${aside}-${kind}`);
        if (kind === "fifo") execFileSync("/usr/bin/mkfifo", ["-m", "600", inbox]);
        else writeFileSync(inbox, "not a folder", { mode: 0o600 });
      };
      expect(() => readActionInbox(dir, NOW), kind).toThrow(ActionInboxUnavailableError);
      expect(staged.beforeReaddir).toBeNull();
      // Reset sandbox layout for next iteration.
      rmSync(inbox, { force: true });
      renameSync(`${aside}-${kind}`, inbox);
    }
  });

  it("rejects a symlink swapped into inbox before readdirSync and never returns foreign request files", () => {
    const inbox = folders("inbox", 0o700);
    const req = sampleRequest("11");
    writeFileSync(join(elsewhere, `${req.requestRef}.json`), `${JSON.stringify(req)}\n`, { mode: 0o600 });
    staged.readdirAt = inbox;
    staged.beforeReaddir = linkInPlace(inbox);
    expect(() => readActionInbox(dir, NOW)).toThrow(new ActionInboxUnavailableError(refusal(inbox)));
    expect(staged.beforeReaddir).toBeNull();
  });

  it("readPendingActionRequests returns empty without throwing when inbox is swapped to a FIFO, file, or symlink before readdirSync", () => {
    const inbox = folders("inbox", 0o700);
    const req = sampleRequest("22");
    writeFileSync(join(elsewhere, `${req.requestRef}.json`), `${JSON.stringify(req)}\n`, { mode: 0o600 });

    staged.readdirAt = inbox;
    staged.beforeReaddir = linkInPlace(inbox);
    expect(readPendingActionRequests(dir, NOW).size).toBe(0);
    expect(staged.beforeReaddir).toBeNull();

    rmSync(inbox, { force: true });
    renameSync(aside, inbox);
    staged.readdirAt = inbox;
    staged.beforeReaddir = () => {
      renameSync(inbox, aside);
      execFileSync("/usr/bin/mkfifo", ["-m", "600", inbox]);
    };
    expect(readPendingActionRequests(dir, NOW).size).toBe(0);
    expect(staged.beforeReaddir).toBeNull();
  });

  it("writeActionRequest refuses when inbox is swapped to a symlink after prepare and does not publish into the target", () => {
    const inbox = folders("inbox", 0o700);
    const req = sampleRequest("33");
    // Swap inbox right after staging is opened inside prepare(), before renameSync runs.
    staged.openedAt = actionStagingDirectory(dir);
    staged.afterOpen = linkInPlace(inbox);
    expect(() => writeActionRequest(dir, req)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, `${req.requestRef}.json`))).toBe(false);
    expect(existsSync(join(actionStagingDirectory(dir), `${req.requestRef}.json`))).toBe(false);
  });

  it("writeActionRequest wraps a file swapped into inbox right at renameSync as ActionInboxUnavailableError", () => {
    const inbox = folders("inbox", 0o700);
    const req = sampleRequest("44");
    staged.renameAt = inbox;
    staged.beforeRename = () => {
      renameSync(inbox, aside);
      writeFileSync(inbox, "file", { mode: 0o600 });
    };
    expect(() => writeActionRequest(dir, req)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(actionStagingDirectory(dir), `${req.requestRef}.json`))).toBe(false);
  });

  it("runner-side helpers refuse swapped inbox or taken folders as ActionInboxUnavailableError", () => {
    folders("inbox", 0o700);
    const req = sampleRequest("55");
    writeActionRequest(dir, req);
    const name = `${req.requestRef}.json`;

    // listInboxRequests refuses symlink swapped before readdirSync
    const inbox = actionInboxDirectory(dir);
    staged.readdirAt = inbox;
    staged.beforeReaddir = linkInPlace(inbox);
    expect(() => listInboxRequests(dir)).toThrow(ActionInboxUnavailableError);
    rmSync(inbox, { force: true });
    renameSync(aside, inbox);

    // takeActionRequest refuses taken folder swapped AFTER requireFolder, before renameSync
    const taken = actionTakenDirectory(dir);
    staged.openedAt = taken;
    staged.afterOpen = linkInPlace(taken);
    expect(() => takeActionRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, name))).toBe(false);
    rmSync(taken, { force: true });
    renameSync(aside, taken);

    // Normal take succeeds; missing file returns null
    expect(takeActionRequest(dir, name)).toBe(join(taken, name));
    expect(takeActionRequest(dir, name)).toBeNull();
    expect(listTakenRequests(dir)).toEqual([name]);

    // listTakenRequests refuses swapped taken folder; retireTakenRequest refuses taken swapped AFTER requireFolder, before unlinkSync
    renameSync(taken, aside);
    symlinkSync(elsewhere, taken);
    expect(() => listTakenRequests(dir)).toThrow(ActionInboxUnavailableError);
    rmSync(taken, { force: true });
    renameSync(aside, taken);

    writeFileSync(join(elsewhere, name), "foreign-keep\n", { mode: 0o600 });
    staged.openedAt = taken;
    staged.afterOpen = linkInPlace(taken);
    expect(() => retireTakenRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, name))).toBe(true);
    rmSync(taken, { force: true });
    renameSync(aside, taken);
    retireTakenRequest(dir, name);
    expect(listTakenRequests(dir)).toEqual([]);
  });

  it("wraps ENOENT, ENOTDIR, and EACCES in readTakenRequest, readInboxRequest, ownerFolder, and verifySameFolder (B2)", () => {
    const inbox = folders("inbox", 0o700);
    const taken = actionTakenDirectory(dir);
    const actions = actionsDirectory(dir);
    const req = sampleRequest("61");
    writeActionRequest(dir, req);
    const name = `${req.requestRef}.json`;

    // 1. stateDir is a regular file -> ActionInboxUnavailableError (never raw ENOTDIR).
    const fileState = join(sandbox, "state-as-file");
    writeFileSync(fileState, "not a dir", { mode: 0o600 });
    expect(() => readInboxRequest(fileState, name)).toThrow(ActionInboxUnavailableError);
    expect(() => readTakenRequest(fileState, name)).toThrow(ActionInboxUnavailableError);

    // 2. actions/ is mode 0000 -> ActionInboxUnavailableError (never raw EACCES).
    chmodSync(actions, 0o000);
    try {
      expect(() => readInboxRequest(dir, name)).toThrow(ActionInboxUnavailableError);
      expect(() => readTakenRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    } finally {
      chmodSync(actions, 0o700);
    }

    // 3. ENOENT during openSync in ownerFolder: inspect returns absent/null, prepare throws ActionInboxUnavailableError.
    staged.openFails = { path: inbox, code: "ENOENT" };
    expect(readInboxRequest(dir, name)).toEqual({ gone: true });
    staged.openFails = { path: taken, code: "ENOENT" };
    expect(readTakenRequest(dir, name)).toBeNull();
    staged.openFails = { path: inbox, code: "ENOENT" };
    expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    staged.openFails = null;

    // 4. verifySameFolder sees ENOTDIR when actions is replaced with a regular file after readdirSync.
    staged.readdirAt = inbox;
    staged.afterReaddir = () => {
      renameSync(actions, aside);
      writeFileSync(actions, "file", { mode: 0o600 });
    };
    expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    rmSync(actions, { force: true });
    renameSync(aside, actions);

    // 5. verifySameFolder sees EACCES when actions is chmodded 0000 after readdirSync.
    staged.readdirAt = inbox;
    staged.afterReaddir = () => {
      chmodSync(actions, 0o000);
    };
    try {
      expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    } finally {
      chmodSync(actions, 0o700);
    }

    // 6. takeActionRequest ENOENT catch wraps ENOTDIR when actions becomes a file right at renameSync.
    const missingName = `${sampleRequest("62").requestRef}.json`;
    staged.renameAt = inbox;
    staged.beforeRename = () => {
      renameSync(actions, aside);
      writeFileSync(actions, "file", { mode: 0o600 });
    };
    expect(() => takeActionRequest(dir, missingName)).toThrow(ActionInboxUnavailableError);
    rmSync(actions, { force: true });
    renameSync(aside, actions);
  });

  it("refuses group/world-writable (0777) folders in inspect and verifySameFolder while prepare still tightens (B3)", () => {
    const inbox = folders("inbox", 0o700);
    const taken = actionTakenDirectory(dir);
    const actions = actionsDirectory(dir);
    const req = sampleRequest("71");
    writeActionRequest(dir, req);
    const name = `${req.requestRef}.json`;

    // 1. readPendingActionRequests returns empty Map on a 0777 inbox/.
    chmodSync(inbox, 0o777);
    expect(readPendingActionRequests(dir, NOW).size).toBe(0);

    // 2. Runner helpers refuse 0777 inbox/ and taken/ and actions/.
    expect(() => inspectRunnerFolders(dir)).toThrow(ActionInboxUnavailableError);
    expect(() => listInboxRequests(dir)).toThrow(ActionInboxUnavailableError);
    expect(() => readInboxRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    expect(() => takeActionRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    chmodSync(inbox, 0o700);

    expect(takeActionRequest(dir, name)).toBe(join(taken, name));
    chmodSync(taken, 0o777);
    expect(() => listTakenRequests(dir)).toThrow(ActionInboxUnavailableError);
    expect(() => readTakenRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    expect(() => retireTakenRequest(dir, name)).toThrow(ActionInboxUnavailableError);
    chmodSync(taken, 0o700);
    retireTakenRequest(dir, name);

    chmodSync(actions, 0o777);
    expect(readPendingActionRequests(dir, NOW).size).toBe(0);
    expect(() => listInboxRequests(dir)).toThrow(ActionInboxUnavailableError);
    chmodSync(actions, 0o700);

    // 3. readActionInbox refuses inbox chmodded to 0777 after prepare() and before readdirSync.
    const req2 = sampleRequest("72");
    writeActionRequest(dir, req2);
    staged.readdirAt = inbox;
    staged.beforeReaddir = () => chmodSync(inbox, 0o777);
    expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    chmodSync(inbox, 0o700);

    // 4. writeActionRequest refuses inbox chmodded to 0777 after staging open and before renameSync.
    const req3 = sampleRequest("73");
    const stagedFile = join(actionStagingDirectory(dir), `${req3.requestRef}.json`);
    staged.openedAt = stagedFile;
    staged.afterOpen = () => chmodSync(inbox, 0o777);
    expect(() => writeActionRequest(dir, req3)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(inbox, `${req3.requestRef}.json`))).toBe(false);
    chmodSync(inbox, 0o700);
  });

  it("blocks staging swap before wx open and actions ancestor swap during prepare helpers (S2)", () => {
    const staging = actionStagingDirectory(dir);
    const actions = actionsDirectory(dir);
    folders("inbox", 0o700);

    // 1. writeActionRequest checks staging before openSync(..., "wx") so no file is created in symlink target.
    const req = sampleRequest("81");
    staged.openedAt = staging;
    staged.afterOpen = linkInPlace(staging);
    expect(() => writeActionRequest(dir, req)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, `${req.requestRef}.json`))).toBe(false);
    rmSync(staging, { force: true });
    renameSync(aside, staging);

    // 2. prepareActionInboxFolder, readActionInbox (prepare), and prepareRunnerFolders refuse actions swapped after opening actions, without narrowing elsewhere/inbox.
    const foreignInbox = join(elsewhere, "inbox");
    mkdirSync(foreignInbox, { mode: 0o755 });
    chmodSync(foreignInbox, 0o755);

    for (const runPrepare of [
      () => prepareActionInboxFolder(dir),
      () => readActionInbox(dir, NOW),
      () => prepareRunnerFolders(dir),
    ]) {
      staged.openedAt = actions;
      staged.afterOpen = linkInPlace(actions);
      expect(runPrepare).toThrow(ActionInboxUnavailableError);
      expect(modeOf(foreignInbox)).toBe(0o755);
      rmSync(actions, { force: true });
      renameSync(aside, actions);
    }
  });

  it("kills inode swap, rollback staging swap, post-read swaps, parent actions swap, and ENOENT swap (S3: A18-A20, A22-A24)", () => {
    const inbox = folders("inbox", 0o700);
    const staging = actionStagingDirectory(dir);
    const taken = actionTakenDirectory(dir);
    const actions = actionsDirectory(dir);

    // A18: inbox replaced by a brand-new real 0700 directory (different inode, NOT a symlink).
    const req1 = sampleRequest("91");
    staged.readdirAt = inbox;
    staged.beforeReaddir = () => {
      renameSync(inbox, aside);
      mkdirSync(inbox, { mode: 0o700 });
      writeFileSync(join(inbox, `${req1.requestRef}.json`), `${JSON.stringify(req1)}\n`, { mode: 0o600 });
    };
    expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    rmSync(inbox, { recursive: true, force: true });
    renameSync(aside, inbox);

    // A19: staging swapped to symlink AFTER openSync(staged, "wx"): rollback must NOT unlink foreign file of same name.
    const req2 = sampleRequest("92");
    const name2 = `${req2.requestRef}.json`;
    writeFileSync(join(elsewhere, name2), "foreign-staged-keep\n", { mode: 0o600 });
    staged.openedAt = join(staging, name2);
    staged.afterOpen = linkInPlace(staging);
    expect(() => writeActionRequest(dir, req2)).toThrow(ActionInboxUnavailableError);
    expect(existsSync(join(elsewhere, name2))).toBe(true);
    rmSync(staging, { force: true });
    renameSync(aside, staging);
    rmSync(join(staging, name2), { force: true });

    // A20: inbox swapped AFTER readdirSync (during readRegularFile inside scanInbox).
    const req3 = sampleRequest("93");
    const name3 = `${req3.requestRef}.json`;
    writeActionRequest(dir, req3);
    staged.openedAt = join(inbox, name3);
    staged.afterOpen = linkInPlace(inbox);
    expect(() => readActionInbox(dir, NOW)).toThrow(ActionInboxUnavailableError);
    rmSync(inbox, { force: true });
    renameSync(aside, inbox);

    // A22: parent actions swapped to a symlink pointing back to aside (so inbox keeps its exact dev/ino, only verifySameFolder(actions) in readFolderNames catches it).
    staged.readdirAt = inbox;
    staged.afterReaddir = () => {
      renameSync(actions, aside);
      symlinkSync(aside, actions);
    };
    expect(() => listInboxRequests(dir)).toThrow(ActionInboxUnavailableError);
    rmSync(actions, { force: true });
    renameSync(aside, actions);

    // A23: takeActionRequest ENOENT catch detects inbox swapped to a new folder instead of returning null.
    const missingName = `${sampleRequest("94").requestRef}.json`;
    staged.renameAt = inbox;
    staged.beforeRename = () => {
      renameSync(inbox, aside);
      mkdirSync(inbox, { mode: 0o700 });
    };
    expect(() => takeActionRequest(dir, missingName)).toThrow(ActionInboxUnavailableError);
    rmSync(inbox, { recursive: true, force: true });
    renameSync(aside, inbox);

    // A24: readTakenRequest detects taken swapped AFTER readRegularFile opens the taken file.
    expect(takeActionRequest(dir, name3)).toBe(join(taken, name3));
    staged.openedAt = join(taken, name3);
    staged.afterOpen = linkInPlace(taken);
    expect(() => readTakenRequest(dir, name3)).toThrow(ActionInboxUnavailableError);
    rmSync(taken, { force: true });
    renameSync(aside, taken);
  });
});
