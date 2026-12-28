/**
 * run-share.ts -- What of a diff a run did itself (docs/specs/run-diff-scope.md). A diff holds
 * the work of others too once they were pulled, merged or stepped to. So each file's counts
 * stand beside the sum of the run's own changes to it, and the smaller of the two is the run's.
 *
 * PRIVACY: text and paths are read in memory only. Nothing but counts leaves the caller.
 */
import { type FileHygiene, scanFiles, splitByFile } from "./diff-scan.ts";

const COUNTS = [
  "testFilesGone",
  "testCasesGone",
  "assertionsGone",
  "tautologiesAdded",
  "skipsAdded",
  "suppressionsAdded",
  "emptyCatchesAdded",
] as const;
type Counts = Record<(typeof COUNTS)[number], number>;

interface Touched extends Counts {
  /** Git showed no lines of a change, so nobody knows what of the file is somebody else's. */
  isUnseen: boolean;
}

/** What a run did to each file, `renamed` in what holds it now. */
export class RunChanges {
  readonly #names = new Map<string, string>();
  readonly #files = new Map<string, Touched>();

  constructor(diff: string, renamed: readonly { path: string; from?: string }[]) {
    const parts = splitByFile(diff);
    for (const { path, from } of renamed) if (from !== undefined) this.#join(from, path);
    for (const { text, paths } of parts) {
      if (/^[^\n]*\n(?:[a-z][^\n]*\n)*?rename from /.test(text)) this.#join(paths[0]!, paths.at(-1)!);
    }
    for (const { text, paths } of parts) {
      const name = this.#nameOf(paths.at(-1)!);
      const sum = this.#files.get(name) ?? {
        ...(Object.fromEntries(COUNTS.map((count) => [count, 0])) as Counts),
        isUnseen: false,
      };
      this.#files.set(name, sum);
      for (const file of scanFiles(text)) for (const count of COUNTS) sum[count] += file[count];
      sum.isUnseen ||= /\nBinary files [^\n]* differ\n/.test(text);
    }
  }

  #nameOf(path: string): string {
    let name = path;
    for (let next = this.#names.get(name); next !== undefined; next = this.#names.get(name)) name = next;
    return name;
  }

  #join(from: string, to: string): void {
    const [a, b] = [this.#nameOf(from), this.#nameOf(to)];
    if (a !== b) this.#names.set(a, b);
  }

  has(path: string): boolean {
    return this.#files.has(this.#nameOf(path));
  }

  /** Whether the run left a shortcut in a file that `paths` does not name. */
  hasMoreThan(paths: readonly string[]): boolean {
    const there = new Set(paths.map((path) => this.#nameOf(path)));
    return [...this.#files].some(([name, sum]) => !there.has(name) && COUNTS.some((count) => sum[count] > 0));
  }

  /** What of a diff is the run's: of each kind the smaller count, where both point the same way. */
  shareOf(files: readonly FileHygiene[]): FileHygiene[] {
    return files.flatMap((file) => {
      const path = file.newPath === null || file.newPath === "/dev/null" ? file.oldPath : file.newPath;
      const sum = path === null ? undefined : this.#files.get(this.#nameOf(bytesOf(path)));
      if (sum === undefined) return [];
      if (sum.isUnseen) return [file];
      const share = { ...file };
      for (const count of COUNTS) share[count] = nearerToZero(file[count], sum[count]);
      return [share];
    });
  }
}

const nameOf = (file: FileHygiene): string | null => (file.newPath === "/dev/null" ? file.oldPath : (file.newPath ?? file.oldPath));

/** `files` without what `counted` has too, for the same file and of the same kind. `isThere` says
 *  that the file itself was counted. */
export function notYetCounted(
  files: readonly FileHygiene[],
  counted: readonly FileHygiene[],
): { file: FileHygiene; isThere: boolean }[] {
  return files.map((file) => {
    const others = counted.filter((other) => nameOf(other) === nameOf(file));
    const rest = { ...file };
    for (const count of COUNTS) {
      const shared = others.map((other) => nearerToZero(file[count], other[count]));
      rest[count] -= file[count] < 0 ? Math.min(0, ...shared) : Math.max(0, ...shared);
    }
    return { file: rest, isThere: others.length > 0 };
  });
}

const bytesOf = (path: string): string => Buffer.from(path, "utf8").toString("latin1");

function nearerToZero(a: number, b: number): number {
  if (a > 0 && b > 0) return Math.min(a, b);
  return a < 0 && b < 0 ? Math.max(a, b) : 0;
}

/**
 * The change of merges, as git writes it for more than one side, as plain diffs that hold only
 * the lines that no side of the merge has. Other diffs stay as they are.
 */
export function withoutMergedLines(diff: string): string {
  return diff.split(/(?<=^|\n)(?=diff --)/).map((part) => {
    const [, path] = /^diff --(?:combined|cc) (.*)\n/.exec(part) ?? [];
    if (path === undefined) return part;
    const at = part.search(/^@@@/m);
    const lines = at < 0 ? [] : part.slice(at).split("\n").slice(0, -1);
    const sides = lines.length === 0 ? 2 : /^@+/.exec(lines[0]!)![0].length - 1;
    const kept = lines.filter((line) => line.startsWith("+".repeat(sides)) || line.startsWith("-".repeat(sides)));
    const isGone = /^deleted file mode /m.test(at < 0 ? part : part.slice(0, at));
    if (!isGone && kept.length === 0) return "";
    const name = (side: string) => (path.startsWith('"') ? `"${side}/${path.slice(1)}` : `${side}/${path}`);
    const mode = isGone ? "deleted file mode 100644\n" : "";
    const body = kept.map((line) => `@@ -1 +1 @@\n${line[0]}${line.slice(sides)}\n`).join("");
    return `diff --git ${name("a")} ${name("b")}\n${mode}--- ${name("a")}\n+++ ${isGone ? "/dev/null" : name("b")}\n${body}`;
  }).join("");
}

/** Of the changes of commits that HEAD does not hold, the lines that today's diff has too. */
export function linesAlsoIn(today: string, diff: string): string {
  const there = new Set(today.split("\n"));
  return splitByFile(diff).map(({ text }) => {
    const hunks = text.search(/^@@ /m);
    if (hunks < 0) return text;
    const kept = text.slice(hunks).split("\n").filter((line) => !/^[-+]/.test(line) || there.has(line));
    return text.slice(0, hunks) + kept.join("\n");
  }).join("");
}
