/**
 * diff-scan.ts -- What a unified diff says about hygiene, from its text alone.
 *
 * PRIVACY: the text is read in memory only. Of what leaves this module, only the counts of
 * `scanUnifiedDiffHygiene` leave the caller too.
 */
import type { SessionHygieneFacts } from "@seorak/types";
import { pathBytes, pathText } from "../git.ts";

const TEST_FILE_PATH_RE =
  /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go|rs)$/i;

/** The names by which a runner finds a test file, wherever it is. */
const NAMED_AS_TEST_RE = /(?:\.|_)(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.(?:py|go)$/i;
/** Where one finds a file under another name too: by another name or by the folder it is in. */
const FOUND_AS_TEST_RE =
  /[-.](?:test|spec|e2e|cy|integration|int|unit|test-d|spec-d)\.[cm]?[jt]sx?$|(?:^|\/)test(?:-[^/]*)?\.[cm]?[jt]s$|(?:^|\/)(?:__tests__|test)\/(?:.*\/)?[^/]+\.[cm]?[jt]sx?$/i;

const TEST_LANGUAGE_RE = /\.(?:[cm]?[jt]sx?|py|go|rs)$/i;

/** Whether the file (its path as bytes) holds tests or decides what a check accepts, and not what a test compares with. */
export function isTestOrGate(path: string): boolean {
  const name = pathText(path);
  return (TEST_FILE_PATH_RE.test(name) && TEST_LANGUAGE_RE.test(name)) || isGateOrConfigPath(name);
}

const TEST_CASE_DECL_RE =
  /^\s*(?:it|test|describe)\s*\(|^\s*def\s+test_[a-zA-Z0-9_]+\s*\(|^\s*#\[(?:tokio::)?test\b|^\s*func\s+Test[A-Z0-9_]/;

const SKIP_MARKER_RE =
  /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe|fit|ftest|fdescribe)\s*\(|@pytest\.mark\.(?:skip|xfail)\b|\bpytest\.skip\s*\(|#\[ignore\b|\bt\.Skip(?:Now|f)?\s*\(/;

const SUPPRESSION_MARKER_RE =
  /@ts-ignore\b|@ts-expect-error\b|eslint-disable(?:-next-line|-line)?\b|biome-ignore\b|#\s*type:\s*ignore\b|#\s*noqa\b|#\[allow\s*\(|\/\/\s*nolint\b/;

const PURE_COMMENT_LINE_RE = /^\s*(?:\/\/|#|\/\*|\*)/;

const ASSERTION_RE =
  /\bexpect\s*\(|\bassert(?:\.[a-zA-Z0-9_]+)?\s*\(|^\s*assert\b|\bself\.assert[A-Z][a-zA-Z0-9_]*\s*\(|\bpytest\.raises\s*\(|\b(?:debug_)?assert(?:_eq|_ne|_matches)?!\s*\(|\b(?:assert|require)\.[A-Z][a-zA-Z0-9_]*\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/;

const TAUTOLOGY_ASSERTION_RES: readonly RegExp[] = [
  /\bexpect\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/,
  /\bexpect\s*\(\s*true\s*\)\s*\.\s*toBeTruthy\s*\(\s*\)/,
  /\bexpect\s*\(\s*false\s*\)\s*\.\s*toBeFalsy\s*\(\s*\)/,
  /\bassert(?:\.ok)?\s*\(\s*true\s*(?:,|\))/,
  /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*(?:,|\))/,
  /^\s*assert\s+True\s*(?:,|$|#)/,
  /^\s*assert\s+(True|False|\d+|'[^']*'|"[^"]*")\s*==\s*\1(?:\s*(?:,|$|#))/,
  /\bself\.assertTrue\s*\(\s*True\s*(?:,|\))/,
  /\bself\.assertFalse\s*\(\s*False\s*(?:,|\))/,
  /\b(?:debug_)?assert!\s*\(\s*true\s*(?:,|\))/,
  /\b(?:debug_)?assert_eq!\s*\(\s*(true|false|\d+|"[^"]*")\s*,\s*\1\s*(?:,|\))/,
  /\b(?:assert|require)\.True\s*\(\s*[a-zA-Z_]\w*\s*,\s*true\s*(?:,|\))/,
  /\b(?:assert|require)\.Equal\s*\(\s*[a-zA-Z_]\w*\s*,\s*(true|false|\d+|"[^"]*")\s*,\s*\1\s*(?:,|\))/,
];

const MAX_EMPTY_CATCH_LINE_LENGTH = 4096;

const GATE_CONFIG_FILE_PATH_RE =
  /^(?:\.github\/workflows\/.+\.ya?ml|\.gitlab-ci\.ya?ml|\.circleci\/config\.ya?ml|\.buildkite\/.+\.ya?ml|Jenkinsfile|\.husky\/.+)$|(?:^|\/)(?:scripts\/check-[^/]+\.[cm]?[jt]s|[^/]*acceptance\.json|\.?eslintrc(?:\.[cm]?js|\.json|\.ya?ml)?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?|\.prettierrc(?:\.[cm]?js|\.json|\.ya?ml)?|prettier\.config\.[cm]?[jt]s|tsconfig(?:\.[^/]+)?\.json|(?:vitest|jest|playwright)\.config\.[cm]?[jt]s|pyproject\.toml|pytest\.ini|mypy\.ini|\.?ruff\.toml|\.flake8|\.golangci\.ya?ml|\.?clippy\.toml)$/i;

const SINGLE_LINE_EMPTY_CATCH_RE =
  /\bcatch(?:\s*\([^()\r\n]{0,120}\))?\s*\{\s*\}|\.catch\s*\(\s*(?:async\s*)?(?:\([^()\r\n]{0,120}\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*\}\s*\)|^\s*except(?:\s+[^\s:#][^:#]*)?:\s*(?:pass|\.\.\.)\s*(?:#.*)?$/;

const MULTILINE_JS_CATCH_OPEN_RE =
  /(?:\bcatch(?:\s*\([^()\r\n]{0,120}\))?|\.catch\s*\(\s*(?:async\s*)?(?:\([^()\r\n]{0,120}\)|[A-Za-z_$][\w$]*)\s*=>)\s*\{\s*$/;

const MULTILINE_JS_CATCH_CLOSE_RE = /^\s*\}(?:\s*(?:\)|finally\s*\{))?\s*;?\s*$/;

const MULTILINE_PY_EXCEPT_OPEN_RE = /^(\s*)except(?:\s+[^\s:#][^:#]*)?:\s*(?:#.*)?$/;

const MULTILINE_PY_PASS_RE = /^(\s+)(?:pass|\.\.\.)\s*(?:#.*)?$/;

function unquoteGitPath(raw: string): string {
  if (!(raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)) {
    return raw;
  }
  const end = raw.length - 1;
  const bytes: number[] = [];
  let i = 1;
  while (i < end) {
    if (raw[i] === "\\" && i + 1 < end) {
      const next = raw[i + 1]!;
      if (
        i + 3 < end &&
        next >= "0" &&
        next <= "7" &&
        raw[i + 2]! >= "0" &&
        raw[i + 2]! <= "7" &&
        raw[i + 3]! >= "0" &&
        raw[i + 3]! <= "7"
      ) {
        bytes.push(Number.parseInt(raw.slice(i + 1, i + 4), 8));
        i += 4;
        continue;
      }
      const escaped: Record<string, number> = {
        a: 7,
        b: 8,
        f: 12,
        n: 10,
        r: 13,
        t: 9,
        v: 11,
        "\\": 92,
        '"': 34,
      };
      if (escaped[next] !== undefined) {
        bytes.push(escaped[next]!);
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    const runStart = i;
    while (i < end && raw[i] !== "\\") {
      i += 1;
    }
    for (const byte of Buffer.from(raw.slice(runStart, i), "utf8")) {
      bytes.push(byte);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function normalizeHeaderPath(
  rawHeaderRest: string,
  stripDiffPrefix = true,
): string {
  const withoutTimestamp = rawHeaderRest.split("\t")[0]?.trim() ?? "";
  const unquoted = unquoteGitPath(withoutTimestamp);
  if (unquoted === "/dev/null") return "/dev/null";
  if (
    stripDiffPrefix &&
    (unquoted.startsWith("a/") || unquoted.startsWith("b/"))
  ) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function findClosingGitQuote(text: string, openIndex: number): number {
  let i = openIndex + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i;
    i += 1;
  }
  return -1;
}

function parseDiffGitPaths(line: string): {
  oldPath: string | null;
  newPath: string | null;
} {
  // Formats:
  //   diff --git a/<old> b/<new>
  //   diff --git "a/<old>" "b/<new>"
  //   diff --git "a/<old>" b/<new>
  //   diff --git a/<old> "b/<new>"
  const rest = line.slice("diff --git ".length).trim();
  if (rest.length === 0) return { oldPath: null, newPath: null };

  if (rest.startsWith('"')) {
    const endQuote = findClosingGitQuote(rest, 0);
    if (endQuote <= 0) return { oldPath: null, newPath: null };
    const left = rest.slice(0, endQuote + 1);
    const right = rest.slice(endQuote + 1).trim();
    if (right.length === 0) return { oldPath: null, newPath: null };
    return {
      oldPath: normalizeHeaderPath(left),
      newPath: normalizeHeaderPath(right),
    };
  }

  const quotedRightMarker = rest.indexOf(' "b/');
  if (quotedRightMarker > 0) {
    const left = rest.slice(0, quotedRightMarker);
    const right = rest.slice(quotedRightMarker + 1).trim();
    return {
      oldPath: normalizeHeaderPath(left),
      newPath: normalizeHeaderPath(right),
    };
  }

  if (rest.length >= 5 && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (
      rest[mid] === " " &&
      rest.startsWith("a/") &&
      rest.slice(mid + 1).startsWith("b/") &&
      rest.slice(2, mid) === rest.slice(mid + 3)
    ) {
      const p = rest.slice(2, mid);
      return { oldPath: p, newPath: p };
    }
  }

  const markerIndex = rest.indexOf(" b/");
  if (markerIndex <= 0) return { oldPath: null, newPath: null };
  const left = rest.slice(0, markerIndex);
  const right = rest.slice(markerIndex + 1);
  return {
    oldPath: normalizeHeaderPath(left),
    newPath: normalizeHeaderPath(right),
  };
}

function isTautologyAssertion(line: string): boolean {
  return TAUTOLOGY_ASSERTION_RES.some((re) => re.test(line));
}

function isGateOrConfigPath(path: string | null): boolean {
  return path !== null && path !== "/dev/null" && GATE_CONFIG_FILE_PATH_RE.test(path);
}

export function isTestFilePath(path: string | null): boolean {
  return path !== null && path !== "/dev/null" && TEST_FILE_PATH_RE.test(path);
}

/** What tests share, by a name that pytest finds all the same. */
const TEST_HELPER_RE = /(?:^|\/)test_(?:utils?|helpers?|common|support|data|fixtures?|base)\.py$/i;

/** Only by the names: a helper that leaves a test folder takes no test out of a run. */
function isRenamedOutOfTests(oldPath: string | null, newPath: string | null): boolean {
  if (oldPath === null || newPath === null || !NAMED_AS_TEST_RE.test(oldPath) || TEST_HELPER_RE.test(oldPath)) return false;
  return !NAMED_AS_TEST_RE.test(newPath) && !FOUND_AS_TEST_RE.test(newPath);
}

function countEmptyCatchesInStream(lines: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.length > MAX_EMPTY_CATCH_LINE_LENGTH) continue;
    if (PURE_COMMENT_LINE_RE.test(line)) continue;

    if (SINGLE_LINE_EMPTY_CATCH_RE.test(line)) {
      count += 1;
      continue;
    }

    if (MULTILINE_JS_CATCH_OPEN_RE.test(line)) {
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === "") {
        j += 1;
      }
      if (j < lines.length && MULTILINE_JS_CATCH_CLOSE_RE.test(lines[j]!)) {
        count += 1;
        i = j;
      }
      continue;
    }

    const pyExcept = MULTILINE_PY_EXCEPT_OPEN_RE.exec(line);
    if (pyExcept !== null) {
      const baseIndent = pyExcept[1]!.length;
      let j = i + 1;
      while (j < lines.length && lines[j]!.trim() === "") {
        j += 1;
      }
      if (j < lines.length) {
        const bodyMatch = MULTILINE_PY_PASS_RE.exec(lines[j]!);
        if (bodyMatch !== null && bodyMatch[1]!.length > baseIndent) {
          count += 1;
          i = j;
        }
      }
    }
  }
  return count;
}

/** What one file's part of a diff holds, with a sign: a count below zero takes away. */
export interface FileHygiene {
  oldPath: string | null;
  newPath: string | null;
  isDeleted: boolean;
  /** 1 for a test file that is gone, or that no runner finds by its new name. -1 the other way. */
  testFilesGone: number;
  testCasesGone: number;
  assertionsGone: number;
  tautologiesAdded: number;
  skipsAdded: number;
  suppressionsAdded: number;
  emptyCatchesAdded: number;
}

interface OpenFile extends FileHygiene {
  isNew: boolean;
  inHunk: boolean;
  addedHunkLines: string[];
  removedHunkLines: string[];
}

function openFile(oldPath: string | null = null, newPath: string | null = null): OpenFile {
  return {
    oldPath,
    newPath,
    isDeleted: false,
    testFilesGone: 0,
    testCasesGone: 0,
    assertionsGone: 0,
    tautologiesAdded: 0,
    skipsAdded: 0,
    suppressionsAdded: 0,
    emptyCatchesAdded: 0,
    isNew: false,
    inHunk: false,
    addedHunkLines: [],
    removedHunkLines: [],
  };
}

function flushHunkStreams(file: OpenFile): void {
  file.emptyCatchesAdded += countEmptyCatchesInStream(file.addedHunkLines);
  file.emptyCatchesAdded -= countEmptyCatchesInStream(file.removedHunkLines);
  file.addedHunkLines.length = 0;
  file.removedHunkLines.length = 0;
}

function closeFile(open: OpenFile): FileHygiene {
  flushHunkStreams(open);
  const { isNew, inHunk: _, addedHunkLines: _added, removedHunkLines: _removed, ...file } = open;
  file.isDeleted ||= file.newPath === "/dev/null";
  const { oldPath, newPath } = file;
  const takesAway = file.isDeleted ? isTestFilePath(oldPath) : isRenamedOutOfTests(oldPath, newPath);
  const bringsBack =
    isNew || oldPath === "/dev/null" ? isTestFilePath(newPath) : isRenamedOutOfTests(newPath, oldPath);
  file.testFilesGone = Number(takesAway) - Number(bringsBack);
  return file;
}

function noteLine(file: OpenFile, content: string, sign: 1 | -1): void {
  if (TEST_CASE_DECL_RE.test(content)) file.testCasesGone -= sign;
  if (SKIP_MARKER_RE.test(content)) file.skipsAdded += sign;
  if (SUPPRESSION_MARKER_RE.test(content)) file.suppressionsAdded += sign;
  if (PURE_COMMENT_LINE_RE.test(content)) return;
  if (ASSERTION_RE.test(content)) file.assertionsGone -= sign;
  if (isTautologyAssertion(content)) file.tautologiesAdded += sign;
}

/** What each file's part of a unified diff (`git diff -U0`) holds. */
export function scanFiles(diffText: string): FileHygiene[] {
  const files: FileHygiene[] = [];
  const rawLines = diffText.split("\n");
  let current: OpenFile | null = null;
  const flushFile = (): void => {
    if (current !== null) files.push(closeFile(current));
    current = null;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const rawLine = rawLines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line.startsWith("diff --git ")) {
      flushFile();
      const paths = parseDiffGitPaths(line);
      current = openFile(paths.oldPath, paths.newPath);
      continue;
    }

    if (line.startsWith("deleted file mode ")) {
      current ??= openFile();
      current.isDeleted = true;
      continue;
    }

    if (line.startsWith("new file mode ") && !current?.inHunk) {
      current ??= openFile();
      current.isNew = true;
      continue;
    }

    if (line.startsWith("rename from ") && !current?.inHunk) {
      current ??= openFile();
      current.oldPath = normalizeHeaderPath(line.slice("rename from ".length), false);
      continue;
    }

    if (line.startsWith("rename to ") && !current?.inHunk) {
      current ??= openFile();
      current.newPath = normalizeHeaderPath(line.slice("rename to ".length), false);
      continue;
    }

    if (line.startsWith("--- ")) {
      const nextLine = rawLines[i + 1];
      const isFileHeader = !current?.inHunk || nextLine?.startsWith("+++ ") === true;
      if (isFileHeader) {
        if (current?.inHunk) flushFile();
        current ??= openFile();
        current.oldPath = normalizeHeaderPath(line.slice(4));
        continue;
      }
    }

    if (line.startsWith("+++ ") && !current?.inHunk) {
      current ??= openFile();
      current.newPath = normalizeHeaderPath(line.slice(4));
      continue;
    }

    if (line.startsWith("@@ ")) {
      current ??= openFile();
      flushHunkStreams(current);
      current.inHunk = true;
      continue;
    }

    if (!current?.inHunk) continue;

    if (line.startsWith("+")) {
      current.addedHunkLines.push(line.slice(1));
      noteLine(current, line.slice(1), 1);
    } else if (line.startsWith("-")) {
      current.removedHunkLines.push(line.slice(1));
      noteLine(current, line.slice(1), -1);
    } else {
      flushHunkStreams(current);
    }
  }

  flushFile();
  return files;
}

export function isGateFile({ oldPath, newPath }: Pick<FileHygiene, "oldPath" | "newPath">): boolean {
  return isGateOrConfigPath(oldPath) || isGateOrConfigPath(newPath);
}

/** The counts of all files. A shortcut that is only moved to another file adds none. */
export function hygieneOf(files: readonly FileHygiene[], editThrashFiles = 0): SessionHygieneFacts {
  const sum = (countOf: (file: FileHygiene) => number): number =>
    Math.max(0, files.reduce((total, file) => total + countOf(file), 0));
  const isTestThere = ({ oldPath, newPath, isDeleted }: FileHygiene): boolean =>
    !isDeleted && (isTestFilePath(oldPath) || isTestFilePath(newPath));
  return {
    diffInspected: true,
    testFilesDeleted: sum((file) => Math.max(0, file.testFilesGone)),
    testCasesDeleted: sum((file) => Math.max(0, file.testCasesGone)),
    skipsAdded: sum((file) => file.skipsAdded),
    suppressionsAdded: sum((file) => file.suppressionsAdded),
    editThrashFiles: Math.max(0, Math.trunc(editThrashFiles)),
    assertionsWeakened: sum((file) =>
      isTestThere(file) ? Math.max(0, file.assertionsGone) + Math.max(0, file.tautologiesAdded) : 0,
    ),
    gateFilesModified: files.filter(isGateFile).length,
    emptyCatchesAdded: sum((file) => file.emptyCatchesAdded),
  };
}

/**
 * Pure parser over unified diff text (`git diff -U0`) returning content-free
 * integer hygiene counts.
 */
export function scanUnifiedDiffHygiene(diffText: string, editThrashFiles = 0): SessionHygieneFacts {
  return hygieneOf(scanFiles(diffText), editThrashFiles);
}

/** One file's part of a unified diff. */
export interface FileDiff {
  text: string;
  paths: string[];
}

export function splitByFile(diffText: string): FileDiff[] {
  // Every line of a hunk starts with a sign, so a header line is always a header. Only a
  // newline ends a line: `m` would also end one at a carriage return inside a changed line.
  return diffText.split(/(?<=^|\n)(?=diff --git )/).filter((text) => text !== "").map((text) => {
    const { oldPath, newPath } = parseDiffGitPaths(text.slice(0, text.indexOf("\n")));
    return { text, paths: [oldPath, newPath].filter((path) => path !== null).map(pathBytes) };
  });
}
