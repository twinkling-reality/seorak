/**
 * The linux platform adapter (ADR 011 decision 5). The only module in the
 * ledger that names /proc.
 *
 * Private bytes are allocated blocks of files whose links all sit inside the
 * item, which is exact only on filesystems without block sharing. On btrfs,
 * xfs, or any filesystem this adapter cannot name, reflinks can share blocks
 * invisibly, so private bytes are null there rather than a guess.
 *
 * Names are read as bytes: a folder holding a name that is not UTF-8 is
 * unreadable, since such a name cannot be looked up or tested as text.
 * Linux keeps no mount status, so a mount shows only by its device (a bind
 * mount of the same filesystem does not show). Node cannot list an open
 * descriptor, so a waiting folder is checked by lstat before its listing and
 * again after its entries are read: its device and inode must be the ones
 * its listing found, and a link in its own name never is. Not caught: a swap
 * made and undone between the two checks, and the same folder moved out of
 * the tree and reached again through a link swapped in above it.
 */
import { lstatSync, readFileSync, readdirSync, readlinkSync, statfsSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { parseListening } from "./proc-net.ts";
import { readProcessTable } from "./ps.ts";
import {
  isWithin,
  type MeasureItem,
  type MeasureOptions,
  type ProcessTableReader,
  type PlatformAdapter,
  type ProcessSnapshot,
  type SnapshotOptions,
} from "./types.ts";
import { folded, isCredentialName, matchKey } from "../protection.ts";
import { resumableWalk, walkTree, type WalkEntry, type WalkResult, type WalkState, type WalkTop, type WalkWant } from "./walker.ts";

/** statfs magic numbers of filesystems that cannot share blocks between files. */
const NO_SHARED_BLOCKS = new Set([
  0xef53, // ext2, ext3, ext4
  0x01021994, // tmpfs
]);

export interface LinuxAdapterDeps {
  procRoot?: string;
  /** statfs type of the filesystem holding a path, or null when unreadable. */
  fsType?: (path: string) => number | null;
  uid?: number;
  now?: () => number;
  readTable?: ProcessTableReader;
  /** Ends each tool the adapter has running, and starts none once it has aborted. */
  signal?: AbortSignal | undefined;
}

function defaultFsType(path: string): number | null {
  try {
    return Number(statfsSync(path).type);
  } catch {
    return null;
  }
}

/** One entry by lstat: "gone" when it was removed since the listing, null when it could not be checked. */
function entryFor(path: string, name: string, privateKnown: boolean): WalkEntry | "gone" | null {
  try {
    const stat = lstatSync(join(path, name));
    const type = stat.isFile()
      ? "file"
      : stat.isDirectory()
        ? "dir"
        : stat.isSymbolicLink()
          ? "symlink"
          : "other";
    const allocated = Number(stat.blocks) * 512;
    return {
      name,
      type,
      inode: Number(stat.ino),
      links: Number(stat.nlink),
      size: Number(stat.size),
      allocated,
      privateBytes: privateKnown ? allocated : null,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      uid: Number(stat.uid),
      mode: Number(stat.mode) & 0o7777,
      dataless: false,
      cloneId: null,
      device: Number(stat.dev),
      // readdir gives no count to check a listing against.
      entryCount: null,
      // No mount status: a mount shows by its device.
      mountPoint: type === "dir" ? false : null,
    };
  } catch (error) {
    // Removed between the listing and the stat: it is gone, not unreadable. Anything else could not be checked.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : null;
  }
}

/** Whether the folder at `path` now is the one wanted: a folder, not a link, with that device and inode. */
function isFolder(path: string, want: WalkWant | null): boolean {
  if (want === null) return true;
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && Number(stat.dev) === want.device && Number(stat.ino) === want.inode;
  } catch {
    return false;
  }
}

export function listDirLinux(path: string, privateKnown: boolean, want: WalkWant | null = null): WalkEntry[] | null {
  if (!isFolder(path, want)) return null;
  let raw: Buffer[];
  try {
    raw = readdirSync(path, { encoding: "buffer" });
  } catch {
    return null;
  }
  const out: WalkEntry[] = [];
  for (const bytes of raw) {
    const name = bytes.toString("utf8");
    // A name that is not UTF-8 would be looked up and tested as another name.
    if (!Buffer.from(name, "utf8").equals(bytes)) return null;
    const entry = entryFor(path, name, privateKnown);
    // An entry that could not be checked leaves the folder's listing unknown.
    if (entry === null) return null;
    if (entry !== "gone") out.push(entry);
  }
  // Still the same folder once its entries are read, or they may be another's.
  if (!isFolder(path, want)) return null;
  return out;
}

function readLink(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

function processUid(procRoot: string, pid: number): number | null {
  try {
    const status = readFileSync(join(procRoot, String(pid), "status"), "utf8");
    const match = /^Uid:\s+(\d+)/m.exec(status);
    return match === null ? null : Number(match[1]);
  } catch {
    return null;
  }
}

function numericDirs(path: string): number[] {
  try {
    return readdirSync(path)
      .filter((name) => /^\d+$/.test(name))
      .map(Number)
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
}

export function createLinuxAdapter(deps: LinuxAdapterDeps = {}): PlatformAdapter {
  const procRoot = deps.procRoot ?? "/proc";
  const fsType = deps.fsType ?? defaultFsType;
  const uid = deps.uid ?? process.getuid?.() ?? -1;
  const now = deps.now ?? Date.now;
  const readTable = deps.readTable ?? readProcessTable;

  const measureOne = (path: string, resume: WalkState | null, deadline: number): WalkResult | null => {
    if (!path.startsWith("/")) return null;
    const root = normalize(path).replace(/(.)\/+$/, "$1");
    const type = fsType(root);
    const privateKnown = type !== null && NO_SHARED_BLOCKS.has(type);
    let lister = (dir: string, want: WalkWant | null) => listDirLinux(dir, privateKnown, want);
    // A stored walk the walker would not resume starts over, so the root's facts are read again.
    const from = resumableWalk(resume) ? resume : null;
    let top: WalkTop | null = null;
    if (from === null) {
      let stat;
      try {
        stat = lstatSync(root);
      } catch {
        return null;
      }
      // No mount status: the root is measured wherever it sits.
      top = { device: Number(stat.dev), entryCount: null, inode: Number(stat.ino), mountPoint: false };
      if (!stat.isDirectory()) {
        // A root that is not a directory is measured as itself.
        const self = entryFor(dirname(root), basename(root), privateKnown);
        if (self === null || self === "gone") return null;
        lister = (dir: string) => (dir === root ? [self] : null);
      }
    }
    try {
      // Folders inside are held to this process's uid, as the runner holds them to its own.
      return walkTree(root, lister, deadline, now, from, isCredentialName, process.getuid?.() ?? null, false, top);
    } catch {
      return null;
    }
  };

  const ownPids = (pids?: readonly number[]): number[] =>
    (pids === undefined ? numericDirs(procRoot) : [...pids]).filter(
      (pid) => processUid(procRoot, pid) === uid,
    );

  return {
    platform: "linux",
    bytesBasis: "allocated_unshared",

    async measureTree(path: string, options: MeasureOptions): Promise<WalkResult | null> {
      const budgetMs = Math.max(0, Math.floor(options.budgetMs));
      return measureOne(path, options.resume ?? null, now() + budgetMs);
    },

    async measureMany(items: readonly MeasureItem[], options: { budgetMs: number }) {
      const deadline = now() + Math.max(0, Math.floor(options.budgetMs));
      const out: Array<WalkResult | null> = [];
      for (let index = 0; index < items.length; index += 1) {
        if (index > 0 && now() >= deadline) break;
        out.push(measureOne(items[index]!.path, items[index]!.resume ?? null, deadline));
      }
      return out;
    },

    async processSnapshot(options: SnapshotOptions): Promise<ProcessSnapshot | null> {
      const takenAtMs = now();
      const table = await readTable(
        options.timeoutMs,
        takenAtMs,
        options.pids,
        options.sessionHosts,
        deps.signal,
      );
      if (table === null) return null;
      // Compared folded, as processesUnder compares what is kept.
      const roots = options.underRoots?.map(matchKey);
      const keep = (name: string) =>
        name.startsWith("/") && (roots === undefined || roots.some((root) => isWithin(folded(normalize(name)), root)));
      const pids = ownPids(options.pids);
      const cwd = new Map<number, string>();
      const text = new Map<number, string[]>();
      const open = new Map<number, string[]>();
      for (const pid of pids) {
        const base = join(procRoot, String(pid));
        const dir = readLink(join(base, "cwd"));
        if (dir !== null && dir.startsWith("/") && dir !== "/") cwd.set(pid, normalize(dir));
        const exe = readLink(join(base, "exe"));
        if (exe !== null && keep(exe)) text.set(pid, [normalize(exe)]);
        const fds: string[] = [];
        for (const fd of numericDirs(join(base, "fd"))) {
          const target = readLink(join(base, "fd", String(fd)));
          if (target !== null && keep(target)) fds.push(normalize(target));
        }
        if (fds.length > 0) open.set(pid, fds);
      }
      const wanted = new Set(pids);
      return {
        takenAtMs,
        processes: table.filter((row) => wanted.has(row.pid)),
        cwd,
        text,
        open,
      };
    },

    async listeningPorts(options) {
      const read = (name: string): string | null => {
        try {
          return readFileSync(join(procRoot, "net", name), "utf8");
        } catch {
          return null;
        }
      };
      const tcp = read("tcp");
      const tcp6 = read("tcp6");
      if (tcp === null && tcp6 === null) return null;
      const listening = [...parseListening(tcp ?? "", 4), ...parseListening(tcp6 ?? "", 6)];
      const byInode = new Map(listening.map((row) => [row.inode, row]));
      const out: Array<{ pid: number; port: number; address: string }> = [];
      for (const pid of ownPids(options.pids)) {
        const fdDir = join(procRoot, String(pid), "fd");
        for (const fd of numericDirs(fdDir)) {
          const target = readLink(join(fdDir, String(fd)));
          const match = target === null ? null : /^socket:\[(\d+)\]$/.exec(target);
          const row = match === null ? undefined : byInode.get(Number(match![1]));
          if (row !== undefined) out.push({ pid, port: row.port, address: row.address });
        }
      }
      return out;
    },

    birthTimeMs(path) {
      try {
        const value = lstatSync(path).birthtimeMs;
        return Number.isFinite(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    },

    volumeSpace(path) {
      try {
        const stats = statfsSync(path);
        return {
          totalBytes: Number(stats.blocks) * Number(stats.bsize),
          freeBytes: Number(stats.bavail) * Number(stats.bsize),
        };
      } catch {
        return null;
      }
    },

    async syncState() {
      // No iCloud on linux. Other sync clients are not modeled.
      return { synced: false };
    },

    isPrivacyProtected() {
      return false;
    },
  };
}
