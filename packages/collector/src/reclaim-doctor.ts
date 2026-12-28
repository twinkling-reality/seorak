/**
 * `seorak reclaim doctor`: for each folder the runner sets items aside in, and
 * for the Trash, what can stop the runner there (ADR 011, 8d): something there
 * that is not a folder, a mode and owner that do not let this user write in it,
 * or a BSD flag or an ACL on that folder itself. It says "can stop", never
 * "stops": for set-aside folders it reads that an ACL is there and not its
 * entries, and which flag stops a rename depends on where the item sits. For
 * the Trash alone, when `readFlags` reports `flagged`, it checks BSD flags
 * through `readBsdFlags` and reads the Trash folder's own ACL entries through
 * `/bin/ls -lde -- <path>` so macOS's single stock `group:everyone deny delete`
 * entry (which does not stop moving items in) counts as `clear`; any blocking
 * BSD flag, any other or extra ACL entry, or any read/parse failure stays
 * `flagged`.
 *
 * It reads each folder's own attributes and never anything below it: a flag on
 * an item inside a folder is the runner's to find, per item, when it acts. It
 * changes nothing. It writes, creates and narrows no file, takes no lock, runs
 * no launchctl, and the only processes it starts are `/usr/bin/find` (via
 * `readFlags` and `readBsdFlags`) and, on a flagged Trash folder alone,
 * `/bin/ls -lde` (attributes of the folder itself, never listing inside). It is
 * macOS only, and says so once rather than guessing.
 *
 * When `find` stops at once with no answer, it keeps its reason to itself, so
 * the doctor opens that one folder and closes it again, reading nothing in it,
 * and says what the system answered. It does so only when a person ran it at a
 * terminal: never from a script, the daemon, the plane or a scan, none of which
 * import this module.
 *
 * The folders come from `setAsideRoots`, the one list the runner's remainder
 * journal is built from, so the doctor reads exactly where a run would set an
 * item aside. Paths print only to the developer's own terminal: nothing here is
 * served, uploaded or handed to the plane.
 */

import { closeSync, constants, lstatSync, openSync, type Stats } from "node:fs";
import { join, sep } from "node:path";
import { setAsideRoots, type SetAsideRole } from "./actions/kinds.ts";
import { FIND, FLAG_READ_TIMEOUT_MS, readBsdFlags, readFlags } from "./actions/locks.ts";
import type { CatalogPlatform } from "./resources/catalog.ts";
import { runCapture, type CaptureResult } from "./resources/platform/exec.ts";

/** Why the doctor reads a folder: one the runner sets items aside in, or the Trash. */
export type DoctorRole = SetAsideRole | "trash";

export interface DoctorFolder {
  /** Absolute. */
  path: string;
  role: DoctorRole;
}

/**
 * What the doctor found on one folder: `clear` when nothing it reads can stop
 * the runner there; `can_stop` when the folder's own attributes can (it is not
 * a folder, or its mode and owner keep this user out), always with why;
 * `flagged` when it carries a flag or an ACL that can; `could_not_tell` when
 * it had no whole answer, always with why; and `absent` when nothing is there.
 */
export type DoctorAnswer = "clear" | "flagged" | "can_stop" | "could_not_tell" | "absent";

export interface DoctorLine extends DoctorFolder {
  answer: DoctorAnswer;
  /** What can stop the runner, or why it could not tell; only on `can_stop` and `could_not_tell`. */
  why?: string;
}

/** Off macOS nothing is read, and `folders` is empty. */
export interface DoctorReport {
  platform: "darwin" | "other";
  folders: DoctorLine[];
}

/** What the doctor reads with. Each is replaced in tests. */
export interface DoctorReaders {
  platform: string;
  readFlags: (paths: readonly string[], timeoutMs: number) => Promise<"clear" | "flagged" | null>;
  /**
   * Trash-only follow-up after `readFlags` answered `flagged`: true ONLY when
   * `path` carries no blocking BSD flag and its sole ACL entry is macOS's stock
   * `0: group:everyone deny delete`. False on any other flag, ACL, symlink, or
   * read/parse failure (fail closed). Never called for any other role or answer.
   */
  isStockTrashAclOnly: (path: string, timeoutMs: number) => Promise<boolean>;
  /** The folder's own attributes, never followed; undefined when nothing is there. Throws on any other failure. */
  lstat: (path: string) => Stats | undefined;
  /** Opens the folder and closes it at once, reading nothing in it. Throws what the open threw. */
  open: (path: string) => void;
  /** Whether a person is at a terminal: stdin and stdout both TTYs. `open` runs only then. */
  interactive: boolean;
  /** The user the doctor reads as, and its groups: whose mode bits apply to a folder. */
  uid: number;
  groups: readonly number[];
  /** Milliseconds, only ever compared with each other. */
  clock: () => number;
  timeoutMs: number;
}

/** The `ls` the Trash ACL follow-up runs: always this binary, never one found on a PATH. */
export const LS = "/bin/ls";

/** The single stock macOS ACL line on `~/.Trash`, which does not stop moving items in. */
export const STOCK_TRASH_ACL = " 0: group:everyone deny delete";

/** Line 0 of `ls -lde -- <path>` for a real directory carrying an ACL (`+`) or xattr + ACL (`@`). */
const DIRECTORY_ACL_HEADER = /^d[r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-][+@] /;

/** Max bytes the single-folder `ls -lde` read may write. */
const LS_READ_MAX_BYTES = 64 * 1024;

/**
 * Whether `stdout` from `/bin/ls -lde -- <path>` proves `path` is a real
 * directory whose sole ACL entry is macOS's stock `group:everyone deny delete`.
 * Fails closed (false) on any other kind/mode, extra or different ACL entry,
 * zero ACL entries, unexpected line, mismatched path, or unsafe path bytes.
 */
export function parseStockTrashAclOnly(stdout: string, path: string): boolean {
  if (!path.startsWith(sep) || /[\0\r\n]/.test(path)) return false;
  if (!stdout.endsWith("\n")) return false;
  const lines = stdout.slice(0, -1).split("\n");
  if (lines.length !== 2) return false;
  const [header, acl] = lines as [string, string];
  if (!DIRECTORY_ACL_HEADER.test(header) || !header.endsWith(` ${path}`)) return false;
  return acl === STOCK_TRASH_ACL;
}

function readTrashLs(path: string, timeoutMs: number): Promise<CaptureResult | null> {
  return runCapture(LS, ["-lde", "--", path], { timeoutMs, maxBytes: LS_READ_MAX_BYTES });
}

export interface StockTrashAclReaders {
  readBsdFlags: (paths: readonly string[], timeoutMs: number) => Promise<"clear" | "flagged" | null>;
  readLs: (path: string, timeoutMs: number) => Promise<CaptureResult | null>;
  clock: () => number;
}

/**
 * Trash-only follow-up after `readFlags` answered `flagged`: true ONLY when
 * `path` carries no blocking BSD flag (`uchg`, `uappnd`, `schg`, `sappnd`,
 * `restricted`) and `/bin/ls -lde -- <path>` confirms a real directory whose
 * sole ACL entry is macOS's stock `0: group:everyone deny delete`. Both steps
 * share `timeoutMs`. Fails closed (false) on any other flag, ACL, symlink,
 * timeout, non-zero exit, or unparseable output.
 */
export async function isStockTrashAclOnly(
  path: string,
  timeoutMs: number,
  readers: StockTrashAclReaders = { readBsdFlags, readLs: readTrashLs, clock: () => performance.now() },
): Promise<boolean> {
  if (!path.startsWith(sep) || /[\0\r\n]/.test(path)) return false;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  const started = readers.clock();
  const bsd = await readers.readBsdFlags([path], timeoutMs);
  if (bsd !== "clear") return false;
  const remainingMs = Math.floor(timeoutMs - (readers.clock() - started));
  if (remainingMs <= 0) return false;
  const listed = await readers.readLs(path, remainingMs);
  if (listed === null || listed.status !== 0) return false;
  return parseStockTrashAclOnly(listed.stdout, path);
}

/** A null from `find` that took at least this much less than its whole budget still counts as one that ran out of time: timers fire late, never early, but a clock can read a little short. */
const TIMER_SLACK_MS = 100;

export function defaultDoctorReaders(
  streams: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } } = { stdin: process.stdin, stdout: process.stdout },
): DoctorReaders {
  return {
    platform: process.platform,
    interactive: streams.stdin.isTTY === true && streams.stdout.isTTY === true,
    uid: process.getuid?.() ?? -1,
    groups: process.getgroups?.() ?? [],
    readFlags,
    isStockTrashAclOnly: (path, timeoutMs) => isStockTrashAclOnly(path, timeoutMs),
    lstat: (path) => lstatSync(path, { throwIfNoEntry: false }),
    open: (path) => closeSync(openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)),
    clock: () => performance.now(),
    timeoutMs: FLAG_READ_TIMEOUT_MS,
  };
}

/** Every folder the runner sets items aside in, then the Trash, each once. */
export function doctorFolders(input: {
  configuredRoots: readonly string[];
  registeredCheckouts: readonly string[];
  platform: CatalogPlatform;
  home: string;
}): DoctorFolder[] {
  const folders: DoctorFolder[] = setAsideRoots(input);
  const trash = join(input.home, ".Trash");
  if (!folders.some((folder) => folder.path === trash)) folders.push({ path: trash, role: "trash" });
  return folders;
}

/** A failed read in plain words, with the code the system gave. */
function failure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EPERM") {
    return "macOS refused it (EPERM, operation not permitted). macOS lets an app read the Trash and other protected folders only with Full Disk Access, or, for Desktop, Documents and Downloads, with Files and Folders access";
  }
  if (code === "EACCES") return "permission was denied (EACCES)";
  return code === undefined ? String((error as Error | null)?.message ?? error) : code;
}

/** What is there in a folder's place, in plain words. */
function kindOf(stats: Stats): string {
  if (stats.isFile()) return "a file";
  if (stats.isFIFO()) return "a FIFO";
  if (stats.isSocket()) return "a socket";
  if (stats.isCharacterDevice() || stats.isBlockDevice()) return "a device";
  return "something other than a folder";
}

/**
 * What in a folder's own attributes, read already, can stop the runner
 * setting an item aside in it: something there that is not a folder, or a
 * mode and owner that do not give this user write and search on it, which
 * the rename into the folder needs. The owner's bits count for the owner, the
 * group's for a member of its group, and others' for anyone else; root writes
 * past any mode. An ACL can grant what the mode does not, so this too is
 * "can stop". Null when nothing here can.
 */
function barredBy(stats: Stats, readers: Pick<DoctorReaders, "uid" | "groups">): string | null {
  if (!stats.isDirectory()) return `it is ${kindOf(stats)}, not a folder, so nothing can be set aside in it`;
  if (readers.uid === 0) return null;
  const shift = stats.uid === readers.uid ? 6 : readers.groups.includes(stats.gid) ? 3 : 0;
  if (((stats.mode >> shift) & 0o3) === 0o3) return null;
  const mode = (stats.mode & 0o777).toString(8).padStart(3, "0");
  return `its mode ${mode} and owner uid ${stats.uid} do not let this user (uid ${readers.uid}) write in it, which setting an item aside needs`;
}

/**
 * Reads each folder: its own attributes first, never followed; nothing more
 * for one that is absent or a link, or whose attributes already say what can
 * stop the runner; then one `find` per folder left, so each answer names its
 * folder. Off macOS it reads nothing.
 */
export async function readDoctor(folders: readonly DoctorFolder[], readers: DoctorReaders): Promise<DoctorReport> {
  if (readers.platform !== "darwin") return { platform: "other", folders: [] };
  const lines: DoctorLine[] = [];
  for (const folder of folders) {
    let stats: Stats | undefined;
    try {
      stats = readers.lstat(folder.path);
    } catch (error) {
      lines.push({ ...folder, answer: "could_not_tell", why: `its own attributes could not be read: ${failure(error)}` });
      continue;
    }
    if (stats === undefined) {
      lines.push({ ...folder, answer: "absent" });
      continue;
    }
    if (stats.isSymbolicLink()) {
      lines.push({ ...folder, answer: "could_not_tell", why: "it is a symbolic link, which the doctor does not follow" });
      continue;
    }
    const barred = barredBy(stats, readers);
    if (barred !== null) {
      lines.push({ ...folder, answer: "can_stop", why: barred });
      continue;
    }
    const started = readers.clock();
    const answer = await readers.readFlags([folder.path], readers.timeoutMs);
    if (answer !== null) {
      if (answer === "flagged" && folder.role === "trash" && (await readers.isStockTrashAclOnly(folder.path, readers.timeoutMs))) {
        lines.push({ ...folder, answer: "clear" });
      } else {
        lines.push({ ...folder, answer });
      }
      continue;
    }
    if (readers.clock() - started >= readers.timeoutMs - TIMER_SLACK_MS) {
      lines.push({ ...folder, answer: "could_not_tell", why: `${FIND} gave no whole answer within ${readers.timeoutMs / 1_000} s` });
      continue;
    }
    // find stopped early and keeps its reason to itself. Opening the folder, and reading nothing in it, shows whether
    // the system refuses it: that is said as found, and anything else is said as not known. Only a folder gets here.
    let why: string;
    if (!readers.interactive) {
      why = `${FIND} stopped with an error, and the cause is not known: run seorak reclaim doctor at a terminal to see whether the system refuses the folder`;
    } else {
      try {
        readers.open(folder.path);
        why = `${FIND} stopped with an error, and the folder opens, so the cause is not known`;
      } catch (error) {
        why = `${FIND} could not read it, and opening it failed: ${failure(error)}`;
      }
    }
    lines.push({ ...folder, answer: "could_not_tell", why });
  }
  return { platform: "darwin", folders: lines };
}

/** 0 only when the doctor read on macOS and every folder that is there is clear; 1 otherwise. */
export function doctorExitCode(report: DoctorReport): 0 | 1 {
  if (report.platform !== "darwin") return 1;
  return report.folders.every((line) => line.answer === "clear" || line.answer === "absent") ? 0 : 1;
}

const ROLE_WORDS = {
  configured: "temp root",
  checkout: "checkout",
  cache: "cache folder",
  agent_data: "agent data folder",
  trash: "Trash",
} as const satisfies Record<DoctorRole, string>;

const ANSWER_WORDS = {
  clear: "clear",
  flagged: "flagged",
  can_stop: "can stop",
  could_not_tell: "could not tell",
  absent: "absent",
} as const satisfies Record<DoctorAnswer, string>;

/** The report as the terminal shows it. */
export function formatDoctor(report: DoctorReport): string {
  if (report.platform !== "darwin") {
    return "seorak reclaim doctor: macOS only. The flags and ACLs it reads are macOS's, so nothing was read.\n";
  }
  const answerWidth = Math.max(...Object.values(ANSWER_WORDS).map((word) => word.length)) + 2;
  const roleWidth = Math.max(...Object.values(ROLE_WORDS).map((word) => word.length)) + 2;
  const out = ["seorak reclaim doctor: what can stop the runner on each folder it sets items aside in, and on the Trash", ""];
  for (const line of report.folders) {
    out.push(`  ${ANSWER_WORDS[line.answer].padEnd(answerWidth)}${ROLE_WORDS[line.role].padEnd(roleWidth)}${line.path}`);
    if (line.why !== undefined) out.push(`  ${" ".repeat(answerWidth + roleWidth)}${line.why}`);
  }
  out.push(
    "",
    "flagged: the folder carries uchg, uappnd, schg, sappnd or restricted, or an ACL (for the Trash, macOS's stock group:everyone deny delete entry alone counts as clear, since it does not stop moving items in; other folders' ACL entries are not read).",
    "can stop: it is not a folder, or its mode and owner do not let you write in it.",
    "To see which flag or ACL a folder carries: ls -lOde <path>",
    "Each folder is read itself, and nothing inside it: the runner finds a flag on an item inside when it acts on that item.",
    "Nothing was changed.",
  );
  return `${out.join("\n")}\n`;
}

/** The report as `--json` prints it. */
export function doctorJson(report: DoctorReport): { platform: DoctorReport["platform"]; clear: boolean; folders: DoctorLine[] } {
  return { platform: report.platform, clear: doctorExitCode(report) === 0, folders: report.folders };
}
