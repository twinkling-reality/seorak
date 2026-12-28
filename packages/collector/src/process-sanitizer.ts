/**
 * process-sanitizer.ts: content-free process command descriptor derivation.
 *
 * Raw process command lines (`ps -o args=`) routinely carry user prompts
 * (`-p "..."`), inline scripts (`-c "..."`, `-e "..."`), environment secrets
 * (`API_KEY=...`), tokens, URLs, and absolute filesystem paths.
 *
 * This module inspects a bounded prefix of the process entry in memory and
 * immediately discards the raw string, returning ONLY a short, shape-pinned
 * binary or closed test/build-runner descriptor (`SAFE_COMMAND_DESCRIPTOR_RE`).
 * No raw argument, path, prompt, environment value, or vendor-specific
 * inference-server special case is ever emitted.
 */

/** Pinned shape every emitted process command descriptor must satisfy. */
export const SAFE_COMMAND_DESCRIPTOR_RE = /^[a-z0-9][a-z0-9._:-]{0,47}$/;

/** Maximum characters of `rawArgs` inspected so multi-kilobyte flag blobs stay O(1). */
const MAX_ARGS_INSPECT_CHARS = 1_024;
const MAX_TOKENS_INSPECT = 10;

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PYTHON_BIN_RE = /^(?:python(?:\d+(?:\.\d+)*)?|pypy3?)$/;
const NODE_BIN_RE = /^(?:node|nodejs|bun|deno|tsx)$/;
const LOGIN_SHELLS = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "tcsh", "csh"]);

/** Closed set of Python `-m <module>` verification/build runners safe to name. */
const PYTHON_MODULE_RUNNERS: Readonly<Record<string, string>> = {
  unittest: "python:unittest",
  pytest: "python:pytest",
  mypy: "python:mypy",
  ruff: "python:ruff",
  flake8: "python:flake8",
  coverage: "python:coverage",
};

/** Closed set of JS/TS CLI entry basenames safe to surface under Node/Bun/Deno. */
const JS_TOOL_BASENAMES: Readonly<Record<string, string>> = {
  vitest: "vitest",
  jest: "jest",
  playwright: "playwright",
  tsc: "tsc",
  tsserver: "tsserver",
  eslint: "eslint",
  biome: "biome",
  vite: "vite",
  next: "next",
  webpack: "webpack",
  esbuild: "esbuild",
  turbo: "turbo",
  mocha: "mocha",
};

/** Closed set of `cargo <subcommand>` runners. */
const CARGO_SUBCOMMANDS: Readonly<Record<string, string>> = {
  test: "cargo:test",
  nextest: "cargo:test",
  bench: "cargo:bench",
  build: "cargo:build",
  check: "cargo:check",
  clippy: "cargo:clippy",
};

/** Closed set of `go <subcommand>` runners. */
const GO_SUBCOMMANDS: Readonly<Record<string, string>> = {
  test: "go:test",
  build: "go:build",
  vet: "go:vet",
};

/** Browser app slugs normalized to `chrome` when matched from a bundle or binary. */
const CHROME_SLUGS = new Set([
  "google-chrome",
  "google-chrome-canary",
  "google-chrome-for-testing",
  "chromium",
  "chrome",
  "chrome-headless-shell",
]);

function posixOrWinBasename(token: string): string {
  const trimmed = token.replace(/[\\/]+$/, "");
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

function slugifyName(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/\.exe$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-");
  if (cleaned.length === 0) return null;
  const bounded = cleaned.slice(0, 40).replace(/[-._]+$/, "");
  return SAFE_COMMAND_DESCRIPTOR_RE.test(bounded) ? bounded : null;
}

function tokenizeBoundedArgs(rawArgs: string): string[] {
  const bounded = rawArgs.slice(0, MAX_ARGS_INSPECT_CHARS);
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < bounded.length; i += 1) {
    const ch = bounded[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < bounded.length) {
        i += 1;
        current += bounded[i]!;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
        if (tokens.length >= MAX_TOKENS_INSPECT) break;
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0 && tokens.length < MAX_TOKENS_INSPECT) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Detect macOS `.app` bundle executables, whose unquoted paths in `ps -o args=`
 * often contain spaces (for example `/Applications/Google Chrome.app/Contents/...`).
 */
function classifyAppBundleCommand(ucomm: string, rawArgs: string): string | null {
  const prefix = rawArgs.slice(0, MAX_ARGS_INSPECT_CHARS);
  // Only the bundle whose executable IS this process counts: a `.app` path that
  // merely appears as an argument (codesign, open, a test fixture) must not
  // rename the process, so the kernel name has to lead the MacOS executable.
  const kernelName = ucomm.trim();
  if (kernelName.length === 0) return null;
  const marker = `.app/Contents/MacOS/${kernelName}`;
  const markerAt = prefix.indexOf(marker);
  if (markerAt === -1) return null;
  const rootBundle = /(?:^|\/)([^/]+\.app)\/Contents\//i.exec(
    prefix.slice(0, markerAt + marker.length),
  );
  if (rootBundle === null) return null;

  const rawAppName = rootBundle[1]!.replace(/\.app$/i, "");
  const rawSlug = slugifyName(rawAppName);
  if (rawSlug === null) return null;
  if (PYTHON_BIN_RE.test(rawSlug)) {
    const macosBin = /\.app\/Contents\/MacOS\/[^\s]+\s*(.*)$/i.exec(prefix);
    const tail = macosBin?.[1] ?? "";
    return classifyPythonArgs(tokenizeBoundedArgs(tail));
  }
  const baseSlug = CHROME_SLUGS.has(rawSlug) ? "chrome" : rawSlug;

  const isHelperBundle = /\/[^/]*Helper[^/]*\.app\/Contents\//i.test(prefix);
  const hasHeadlessFlag = /(?:^|\s)--headless(?:=|\s|$)/.test(prefix);
  const processTypeMatch = /(?:^|\s)--type=([A-Za-z0-9-]+)(?:\s|$)/.exec(prefix);
  const processType = processTypeMatch?.[1] ?? null;

  if (hasHeadlessFlag && baseSlug === "chrome") {
    return `${baseSlug}:headless`;
  }
  if (processType === "gpu-process") {
    return `${baseSlug}:gpu`;
  }
  if (processType === "renderer" && baseSlug === "chrome") {
    return `${baseSlug}:renderer`;
  }
  if (isHelperBundle || processType !== null) {
    return `${baseSlug}:helper`;
  }
  return baseSlug;
}

function classifyJsToolToken(token: string | undefined): string | null {
  if (!token || token.startsWith("-")) return null;
  const normalized = token.replaceAll("\\", "/").toLowerCase();
  const base = posixOrWinBasename(normalized).replace(/\.(?:[cm]?[jt]s|exe)$/i, "");
  const direct = JS_TOOL_BASENAMES[base];
  if (direct !== undefined) return direct;
  // Handle paths like `.../node_modules/vitest/dist/cli.mjs` or `@playwright/test`.
  for (const [key, descriptor] of Object.entries(JS_TOOL_BASENAMES)) {
    if (
      normalized.includes(`/node_modules/${key}/`) ||
      normalized.includes(`/node_modules/.bin/${key}`) ||
      (key === "playwright" && normalized.includes("/@playwright/test/"))
    ) {
      return descriptor;
    }
  }
  return null;
}

function classifyPythonArgs(argsAfterBin: readonly string[]): string {
  for (let i = 0; i < argsAfterBin.length; i += 1) {
    const arg = argsAfterBin[i]!;
    if (arg === "-c" || arg === "-") return "python";
    if (arg === "-m") {
      const mod = argsAfterBin[i + 1]?.toLowerCase().split(".")[0] ?? "";
      return PYTHON_MODULE_RUNNERS[mod] ?? "python";
    }
    if (arg.startsWith("-m") && arg.length > 2) {
      const mod = arg.slice(2).toLowerCase().split(".")[0] ?? "";
      return PYTHON_MODULE_RUNNERS[mod] ?? "python";
    }
    if (!arg.startsWith("-")) {
      const scriptBase = posixOrWinBasename(arg).toLowerCase().replace(/\.py$/i, "");
      if (scriptBase === "pytest" || scriptBase === "py.test") return "python:pytest";
      if (scriptBase === "unittest") return "python:unittest";
      return "python";
    }
  }
  return "python";
}

function classifyPackageRunnerArgs(
  runner: string,
  argsAfterBin: readonly string[],
): string {
  const first = argsAfterBin.find((token) => !token.startsWith("-"))?.toLowerCase();
  if (first === "test") return `${runner}:test`;
  if (first === "build") return `${runner}:build`;
  if (first === "lint") return `${runner}:lint`;
  if (first === "typecheck" || first === "check") return `${runner}:typecheck`;
  return runner;
}

/** Kernel accounting names are truncated (16 bytes on macOS, 15 on Linux). */
const UCOMM_TRUNCATION_CHARS = 15;

/**
 * Pick the executable name. The kernel's `ucomm` is authoritative: argv[0] is
 * process-writable and an unquoted path with spaces tokenizes into a directory
 * fragment. argv[0]'s basename is used only to undo `ucomm` truncation, when it
 * extends the truncated name exactly.
 */
function executableName(ucomm: string, argv0: string): string {
  let base = posixOrWinBasename(ucomm.trim());
  if (base.startsWith("-") && LOGIN_SHELLS.has(base.slice(1).toLowerCase())) {
    base = base.slice(1);
  }
  if (base.length === 0 || base.startsWith("-")) return "";
  const argvBase = posixOrWinBasename(argv0);
  if (
    base.length >= UCOMM_TRUNCATION_CHARS &&
    argvBase.length > base.length &&
    argvBase.startsWith(base)
  ) {
    return argvBase;
  }
  return base;
}

/**
 * Convert a process's kernel `ucomm` and raw `args` line into a bounded,
 * content-free command descriptor matching `SAFE_COMMAND_DESCRIPTOR_RE`.
 *
 * The descriptor is the executable name, optionally qualified by a CLOSED
 * vocabulary read from argv (`python:pytest`, `npm:test`, `chrome:headless`).
 * No argv token is ever echoed: a token either maps into a table here or is
 * dropped. An unknown `ucomm` yields `"other"`.
 */
export function sanitizeProcessCommand(ucomm: string, rawArgs: string = ""): string {
  const bundleDescriptor = classifyAppBundleCommand(ucomm, rawArgs);
  if (bundleDescriptor !== null && SAFE_COMMAND_DESCRIPTOR_RE.test(bundleDescriptor)) {
    return bundleDescriptor;
  }

  const tokens = tokenizeBoundedArgs(rawArgs);
  let cmdIndex = 0;
  while (
    cmdIndex < tokens.length &&
    (ENV_ASSIGNMENT_RE.test(tokens[cmdIndex]!) ||
      posixOrWinBasename(tokens[cmdIndex]!).toLowerCase() === "env")
  ) {
    cmdIndex += 1;
  }

  const argv0 = tokens[cmdIndex] ?? "";
  const argsAfter = tokens.slice(cmdIndex + 1);
  const rawBin = executableName(ucomm, argv0);
  if (rawBin.length === 0) return "other";

  // `uv run python ...` names the interpreter it runs; only a closed interpreter
  // match is unwrapped, so an arbitrary script name after `uv run` never ships.
  if (rawBin.toLowerCase() === "uv" && argsAfter[0]?.toLowerCase() === "run") {
    const inner = argsAfter.slice(1).find((token) => !token.startsWith("-"));
    if (inner !== undefined && PYTHON_BIN_RE.test(posixOrWinBasename(inner).toLowerCase())) {
      const innerIndex = argsAfter.indexOf(inner);
      return classifyPythonArgs(argsAfter.slice(innerIndex + 1));
    }
    return "uv";
  }

  const lowerBin = rawBin.replace(/\.exe$/i, "").toLowerCase();

  if (PYTHON_BIN_RE.test(lowerBin)) {
    return classifyPythonArgs(argsAfter);
  }

  if (NODE_BIN_RE.test(lowerBin)) {
    const jsTool = classifyJsToolToken(
      argsAfter.find((token) => !token.startsWith("-")),
    );
    if (jsTool !== null) return jsTool;
    return lowerBin === "nodejs" ? "node" : lowerBin;
  }

  if (lowerBin === "cargo") {
    const sub = argsAfter.find((token) => !token.startsWith("-"))?.toLowerCase() ?? "";
    return CARGO_SUBCOMMANDS[sub] ?? "cargo";
  }

  if (lowerBin === "go") {
    const sub = argsAfter.find((token) => !token.startsWith("-"))?.toLowerCase() ?? "";
    return GO_SUBCOMMANDS[sub] ?? "go";
  }

  if (lowerBin === "npm" || lowerBin === "pnpm" || lowerBin === "yarn") {
    return classifyPackageRunnerArgs(lowerBin, argsAfter);
  }

  const slug = slugifyName(rawBin);
  if (slug === null) return "other";

  if (CHROME_SLUGS.has(slug)) {
    const prefix = rawArgs.slice(0, MAX_ARGS_INSPECT_CHARS);
    if (/(?:^|\s)--headless(?:=|\s|$)/.test(prefix)) return "chrome:headless";
    const typeMatch = /(?:^|\s)--type=([a-z0-9-]+)(?:\s|$)/.exec(prefix);
    if (typeMatch?.[1] === "gpu-process") return "chrome:gpu";
    if (typeMatch?.[1] === "renderer") return "chrome:renderer";
    if (typeMatch?.[1]) return "chrome:helper";
    return "chrome";
  }

  return SAFE_COMMAND_DESCRIPTOR_RE.test(slug) ? slug : "other";
}
