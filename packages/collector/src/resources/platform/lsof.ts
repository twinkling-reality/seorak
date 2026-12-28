/**
 * Pure parsers for `lsof -F0` output, the one process snapshot the darwin
 * adapter takes per pass (never `lsof +D` per path). Field output is NUL
 * terminated: `p<pid>` opens a process set, `f<fd>` a file set, `n<name>` its
 * name. Locations parsed here stay in memory on this machine.
 */
import { normalize } from "node:path";

export interface LsofFiles {
  /** Working directory per pid, in its first reading (every caret a caret). */
  cwd: Map<number, string>;
  /** A working directory's other readings, when lsof printed it in caret notation. */
  cwdAlso: Map<number, string[]>;
  /** Executable and mapped program text per pid. */
  text: Map<number, string[]>;
  /** Open regular files and directories per pid. */
  open: Map<number, string[]>;
}

function fields(stdout: string): string[] {
  return stdout.includes("\0")
    ? stdout.split("\0").map((token) => token.replace(/^\r?\n/, ""))
    : stdout.split(/\r?\n/);
}

/** The most readings one name may have; past it the snapshot is unknown, since no reading can be ruled out. */
export const LSOF_READINGS_MAX = 64;

/** Characters caret notation names: `^@` to `^_` are 0x00 to 0x1f, and `^?` is DEL. */
const CARET_NAMED = /^[A-Z[\\\]^_?]$/;
const ESCAPED: Readonly<Record<string, number>> = { "\\": 0x5c, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09 };

/** The bytes one unit of lsof's text at `index` stands for, and how many characters it takes. */
function unit(text: string, index: number): [bytes: number[], used: number] {
  const char = text[index]!;
  if (char === "\\") {
    const next = text[index + 1];
    if (next === "x" && /^[0-9a-fA-F]{2}$/.test(text.slice(index + 2, index + 4))) {
      return [[parseInt(text.slice(index + 2, index + 4), 16)], 4];
    }
    if (next !== undefined && ESCAPED[next] !== undefined) return [[ESCAPED[next]!], 2];
  }
  const point = text.codePointAt(index)!;
  return [[...Buffer.from(String.fromCodePoint(point), "utf8")], point > 0xffff ? 2 : 1];
}

/**
 * Every name lsof's text could stand for, the reading with every caret a caret
 * first; null past `LSOF_READINGS_MAX`. lsof escapes a backslash as `\\`,
 * backspace, form feed, newline, return and tab as `\b \f \n \r \t`, and a
 * byte it cannot print as `\xNN` (every byte above 0x7f under LC_ALL=C, which
 * the adapter sets); those decode one way. A control character prints in caret
 * notation (`^A`), as a caret followed by the same letter does, so each such
 * pair reads both ways. NUL is in no name, so `^@` is only itself.
 */
export function lsofNameReadings(text: string): string[] | null {
  if (!text.includes("\\") && !text.includes("^")) return [text];
  const out: string[] = [];
  const bytes: number[] = [];
  // Linear between carets; one level deeper at each caret pair, literal first.
  const walk = (start: number): boolean => {
    const mark = bytes.length;
    let index = start;
    while (index < text.length) {
      const next = text[index + 1];
      if (text[index] === "^" && next !== undefined && CARET_NAMED.test(next)) {
        const here = bytes.length;
        bytes.push(0x5e);
        let ok = walk(index + 1);
        bytes.length = here;
        if (ok) {
          bytes.push(next === "?" ? 0x7f : next.charCodeAt(0) - 0x40);
          ok = walk(index + 2);
        }
        bytes.length = mark;
        return ok;
      }
      const [taken, used] = unit(text, index);
      bytes.push(...taken);
      index += used;
    }
    out.push(Buffer.from(bytes).toString("utf8"));
    bytes.length = mark;
    return out.length <= LSOF_READINGS_MAX;
  };
  return walk(0) ? [...new Set(out)] : null;
}

function push(map: Map<number, string[]>, pid: number, value: string): void {
  const list = map.get(pid);
  if (list === undefined) map.set(pid, [value]);
  else list.push(value);
}

/**
 * Parse `lsof -n -P -w -F0pfn ...`. `keep` filters names (for example, to the
 * scanner's roots) so a busy machine's snapshot stays small; a name is kept
 * when any of its readings is, and each reading kept is listed. Null when a
 * name has more readings than `LSOF_READINGS_MAX`.
 */
export function parseLsofFiles(
  stdout: string,
  keep: (path: string) => boolean = () => true,
): LsofFiles | null {
  const out: LsofFiles = { cwd: new Map(), cwdAlso: new Map(), text: new Map(), open: new Map() };
  let pid: number | null = null;
  let fd: string | null = null;
  for (const token of fields(stdout)) {
    if (token.length < 2) continue;
    const tag = token[0];
    const body = token.slice(1);
    if (tag === "p") {
      const parsed = Number(body);
      pid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
      fd = null;
    } else if (tag === "f") {
      fd = body;
    } else if (tag === "n" && pid !== null && fd !== null && body.startsWith("/")) {
      const readings = lsofNameReadings(body);
      if (readings === null) return null;
      const names = [...new Set(readings.map((reading) => normalize(reading)))];
      if (fd === "cwd") {
        const [first, ...also] = names.filter((name) => name !== "/");
        if (first !== undefined) out.cwd.set(pid, first);
        if (first !== undefined && also.length > 0) out.cwdAlso.set(pid, also);
      } else if (fd === "txt" || /^\d+$/.test(fd)) {
        // Names outside every root the caller asked about are left out.
        for (const name of names) if (keep(name)) push(fd === "txt" ? out.text : out.open, pid, name);
      }
      fd = null;
    }
  }
  return out;
}

export interface ListeningPort {
  pid: number;
  port: number;
  address: string;
}

/** Parse `lsof -n -P -w -iTCP -sTCP:LISTEN -F0pn`. */
export function parseLsofListen(stdout: string): ListeningPort[] {
  const out: ListeningPort[] = [];
  const seen = new Set<string>();
  let pid: number | null = null;
  for (const token of fields(stdout)) {
    if (token.length < 2) continue;
    const tag = token[0];
    const body = token.slice(1);
    if (tag === "p") {
      const parsed = Number(body);
      pid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (tag === "n" && pid !== null) {
      const match = /^(.*):(\d{1,5})$/.exec(body);
      if (match === null) continue;
      const port = Number(match[2]);
      if (port < 1 || port > 65_535) continue;
      const address = match[1]!.replace(/^\[(.*)\]$/, "$1");
      const key = `${pid}:${port}:${address}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ pid, port, address });
    }
  }
  return out;
}
