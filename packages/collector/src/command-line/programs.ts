/**
 * Which program a simple command starts, whether that program is a check, and what its
 * exit code can prove. Tables first: a new tool is a new row.
 *
 * What is not in a table is `other`: it may end with anything and says nothing about a
 * check. That is always allowed, a wrong pass never is.
 */
import type { UndoKind, VerificationCheckKind } from "@seorak/types";
import { folderMayBeMissing, type Word } from "./parse.ts";

export interface Check {
  kind: VerificationCheckKind;
  /** False when the program also ends with 0 although it checked nothing. */
  zeroPasses: boolean;
  /** Exit codes that say the check could not do its work, not that it found something. */
  otherCodes?: readonly number[];
}

export type Step =
  /** `mayMiss`: it fails when a folder or file is not as expected, which matters in front of `||`. */
  | { type: "ok"; mayMiss?: boolean }
  | { type: "fails" }
  | { type: "exit"; code: boolean | "last" | { variable: string } }
  | { type: "set"; errexit?: boolean; pipefail?: boolean }
  /** `mayMiss`: the program that starts it can fail before the line runs. */
  | { type: "shell"; line: string; errexit: boolean; pipefail: boolean; replaces: boolean; mayMiss?: boolean }
  /** `otherWork`: the same command also does something that is no check and may fail. */
  | { type: "check"; checks: Check[]; otherWork: boolean; replaces: boolean }
  /** Passes on what is piped to it (`| tail -20`). */
  | { type: "filter"; replaces?: boolean; mayFail?: boolean }
  /** It can change what the rest of the line does, so nothing is said about the line. */
  | { type: "unreadable" }
  | { type: "other"; replaces?: boolean };

const OTHER: Step = { type: "other" };

const words = (text: string): readonly string[] => text.trim().split(/\s+/);
const set = (text: string): ReadonlySet<string> => new Set(words(text));

/** Builtins and small tools that end with 0 wherever an agent puts them in front of a check. */
const HARMLESS = set(
  "export unset echo printf true : sleep pwd date umask",
);
const MAY_MISS = set("cd pushd popd source .");

/** The arguments of one command, read from the left. */
class Args {
  private at = 0;
  private readonly words: readonly Word[];
  constructor(all: readonly Word[]) {
    this.words = all;
  }

  peek(): Word | undefined {
    return this.words[this.at];
  }

  next(): Word | undefined {
    return this.words[this.at++];
  }

  rest(): readonly Word[] {
    return this.words.slice(this.at);
  }

  /**
   * Steps over options. `values` take the next word with them. False when an option is
   * not known, because the word after it could be its value or the command.
   */
  options(flags: ReadonlySet<string>, values: ReadonlySet<string>, prefix?: RegExp): boolean {
    for (;;) {
      const word = this.peek();
      if (word === undefined || !word.text.startsWith("-")) return word?.literal !== false;
      if (word.text === "--") {
        this.at += 1;
        return true;
      }
      this.at += 1;
      if (values.has(word.text)) this.at += 1;
      else if (
        !flags.has(word.text) &&
        !(/^--[\w-]+=/.test(word.text) && !word.text.startsWith("--call=")) &&
        prefix?.test(word.text) !== true
      ) {
        return false;
      }
    }
  }
}

/** True when an argument is one of these options as it stands here, or with a value joined on. */
function hasExactly(args: readonly Word[], options: ReadonlySet<string>): boolean {
  return args.some(({ text }) => {
    if (!text.startsWith("-")) return false;
    if (options.has(text)) return true;
    const value = text.search(/[=:]/);
    return value > 0 && options.has(text.slice(0, value)) && !text.endsWith("=false");
  });
}

/** `--test-name-pattern` and `--testNamePattern` are one option to many tools. */
const plainName = (option: string): string => option.toLowerCase().replaceAll(/[-_]/g, "");
const plainNames = new WeakMap<ReadonlySet<string>, readonly string[]>();
function longNames(options: ReadonlySet<string>): readonly string[] {
  let names = plainNames.get(options);
  if (names === undefined) {
    names = [...options].filter((option) => option.startsWith("--")).map(plainName);
    plainNames.set(options, names);
  }
  return names;
}
/** Letters whose value can stand right behind them (`-j4`, `-rA`). */
const JOINS_VALUE = /[rkjpWPDIX]/;

/**
 * True when an argument is one of these options in any spelling a tool may take: also in
 * other case or with other dashes, and as a letter with a value (`-tfoo`) or among others
 * (`-vh`). For options that take a claim away, where a word too many costs only a claim.
 * `abbreviates`: the tool takes the first letters of a long option too.
 */
function has(args: readonly Word[], options: ReadonlySet<string>, abbreviates = false): boolean {
  if (hasExactly(args, options)) return true;
  return args.some(({ text }) => {
    if (text.startsWith("--")) {
      const name = plainName(text.split("=")[0]!);
      if (name === "" || text.endsWith("=false")) return false;
      return longNames(options).some(
        (option) => option === name || (abbreviates && name.length > 2 && option.startsWith(name)),
      );
    }
    const letters = /^-([a-zA-Z]{2,})/.exec(text)?.[1];
    if (letters === undefined) return false;
    if (options.has(`-${letters[0]}`)) return true;
    if (letters.length > 3 || letters.length + 1 !== text.length) return false;
    for (const letter of letters) {
      if (options.has(`-${letter}`)) return true;
      if (JOINS_VALUE.test(letter)) return false;
    }
    return false;
  });
}

/** The arguments that are neither an option nor the value of one. */
function operands(args: readonly Word[], values: ReadonlySet<string>): Word[] {
  const found: Word[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const { text } = args[index]!;
    if (text === "--") break;
    if (values.has(text)) index += 1;
    else if (!text.startsWith("-") || text === "-") found.push(args[index]!);
  }
  return found;
}

const textOf = (args: readonly Word[]): string => args.map(({ text }) => text).join(" ");

const beforeDashes = (args: readonly Word[]): readonly Word[] => {
  const end = args.findIndex(({ text }) => text === "--");
  return end === -1 ? args : args.slice(0, end);
};

function check(
  kind: VerificationCheckKind,
  zeroPasses = true,
  otherCodes?: readonly number[],
): Step {
  return {
    type: "check",
    checks: [{ kind, zeroPasses, ...(otherCodes !== undefined ? { otherCodes } : {}) }],
    otherWork: false,
    replaces: false,
  };
}

// Programs that start another program.

interface Runner {
  flags?: ReadonlySet<string>;
  values?: ReadonlySet<string>;
  prefix?: RegExp;
  /** Words of its own before the command, as the time limit of `timeout`. */
  operands?: number;
  assignments?: boolean;
  /** It runs builtins of the shell. Every other one starts a program. */
  builtins?: boolean;
  /** It fetches or builds something before the program starts, so it can fail without it. */
  readies?: boolean;
  /** Options with a value joined on that it does not start the program once with. */
  refuses?: RegExp;
}

const NPX: Runner = {
  flags: set("-y --yes --no --no-install -q --quiet --bun --prefer-offline"),
  values: set("-p --package"),
};
const RUNNERS: Readonly<Record<string, Runner>> = {
  env: { flags: set("-i"), values: set("-u -C"), assignments: true },
  "cross-env": { assignments: true },
  sudo: { flags: set("-E -n -H"), values: set("-u -g") },
  time: { flags: set("-p -v -l"), values: set("-f -o") },
  nice: { values: set("-n"), prefix: /^-\d+$/ },
  nohup: {},
  command: { flags: set("-p"), builtins: true },
  timeout: {
    flags: set("--foreground --preserve-status -v"),
    values: set("-k -s --kill-after"),
    prefix: /^--signal=/,
    operands: 1,
  },
  stdbuf: { values: set("-i -o -e"), prefix: /^-[ioe]./ },
  "xvfb-run": { flags: set("-a --auto-servernum"), values: set("-s --server-args -n") },
  xcrun: { flags: set("-r --run -n --no-cache -v --verbose -l --log"), values: set("--sdk -sdk --toolchain -toolchain") },
  fvm: {},
  arch: { flags: set("-arm64 -arm64e -x86_64 -i386 -32 -64 -c"), values: set("-arch -e -d") },
  caffeinate: { flags: set("-d -i -m -s -u -di -dims") },
  dotenv: { values: set("-e -c") },
  npx: NPX,
  bunx: NPX,
  uvx: { values: set("--with --from --python -p") },
  c8: { flags: set("--all --check-coverage"), values: set("-r --reporter -x -n -o") },
  nyc: { flags: set("--all --check-coverage --silent"), values: set("-r --reporter -x -n") },
};
const RUN_OPTIONS = {
  flags: set(
    `--frozen --locked --no-sync --isolated --active -q --quiet -v --all-extras --dev --no-dev
     --all-groups --all-packages --no-project --offline`,
  ),
  values: set("--with-requirements --with --group --extra --python -p --package --project --directory --env-file"),
};
/** `<tool> run <command>`, or `exec` for bundler. */
const ENVIRONMENTS: Readonly<Record<string, string>> = {
  uv: "run",
  poetry: "run",
  pipenv: "run",
  pdm: "run",
  rye: "run",
  hatch: "run",
  pipx: "run",
  bundle: "exec",
  pixi: "run",
  volta: "run",
  asdf: "exec",
  fnm: "exec",
};

/** `<tool> <verb> <command>` for tools with options of their own. */
const STARTERS: Readonly<Record<string, Readonly<Record<string, Runner>>>> = {
  direnv: { exec: { readies: true, operands: 1 } },
  doppler: {
    run: {
      readies: true,
      flags: set("--preserve-env --silent --fallback-only --no-exit-on-write-failure"),
      values: set("-p --project -c --config -t --token --scope --fallback --name-transformer --mount --mount-format"),
      refuses: /^--(?:watch|command|help)=/,
    },
  },
  infisical: {
    run: {
      readies: true,
      flags: set("--expand --include-imports --recursive --secret-overriding --prefer-local-env --telemetry --silent"),
      values: set(
        `--token --projectId --env -e --tags -t --path --project-config-dir -l --log-level --log-format
         --log-destination --domain --profile --org`,
      ),
      refuses: /^--(?:watch|command|help)=/,
    },
  },
  op: {
    run: { readies: true, flags: set("--no-masking"), values: set("--env-file --environment --account"), refuses: /^--help=/ },
  },
  conda: {
    run: {
      flags: set("-s --live-stream --no-capture-output -v --verbose"),
      values: set("-n --name -p --prefix --cwd"),
    },
  },
  dotenvx: {
    run: {
      flags: set("-o --overload --strict --redact"),
      values: set("-f --file --env-file -fk --env-keys-file --profile --convention"),
    },
  },
  rustup: { run: { flags: set("--install"), operands: 1 } },
};
const NIX_FLAGS = set(
  `-L --print-build-logs -v --verbose --quiet --impure --offline --refresh --accept-flake-config --no-write-lock-file
   --no-update-lock-file -i --ignore-env --ignore-environment`,
);
const NIX_VALUES = set(
  `--extra-experimental-features --experimental-features --profile --inputs-from -k --keep --keep-env-var
   -u --unset --unset-env-var -f --file --system`,
);
const NIX_PAIRS = set("--override-input --override-flake --option --redirect");
const MISE_FLAGS = set("-q --quiet -v --verbose -y --yes --raw --silent --fresh-env --no-deps --locked");
const MISE_VALUES = set("-C --cd -E --env -j --jobs");

// Names of scripts, targets and tasks.

const NAMED_KINDS: Readonly<Record<string, VerificationCheckKind>> = Object.fromEntries([
  ...words("test tests e2e unittest unittests").map((name) => [name, "test"]),
  ...words("build compile").map((name) => [name, "build"]),
  ...words("typecheck typechecks tsc types mypy pyright").map((name) => [name, "typecheck"]),
  ...words("lint eslint clippy ruff flake8").map((name) => [name, "lint"]),
]) as Record<string, VerificationCheckKind>;
const WHOLE_NAMES: Readonly<Record<string, VerificationCheckKind>> = {
  "type-check": "typecheck",
  "check-types": "typecheck",
  "check:types": "typecheck",
  "types:check": "typecheck",
  "check:type": "typecheck",
  "type:check": "typecheck",
  "ts:check": "typecheck",
  "check:ts": "typecheck",
  "check:lint": "lint",
  "unit-test": "test",
  "fmt-check": "lint",
  "format:check": "lint",
  "check:format": "lint",
  "fmt:check": "lint",
  "format-check": "lint",
  "check-format": "lint",
  "prettier:check": "lint",
};
/** Tools that a script is named after. */
const TOOL_NAMES = set("jest vitest");
/** Later parts that say what is built (`build:server`), and are other work behind a test. */
const BUILT_PARTS = set("server ui dev debug release");
/** Later parts of a name that make the script something else than a check that ends. */
const OTHER_WORK_PARTS = set(
  `watch ui dev debug serve server open init setup install clean update report list generate
   record up down start stop reset seed migrate prepare db env docker deploy publish release
   format validate snapshot snapshots image push gen deps cleanup teardown codegen fixtures
   logs tools help info kill remove containers cluster certs data
   alias d commands dry clear`,
);
/** Later parts that name only a part of the work, which can be empty. */
const PARTIAL_PARTS = set("staged affected changed related");

/** The words of one part of a name: `clearCache` is `clear` and `cache`. */
const partsOf = (part: string): readonly string[] =>
  words(part.replace(/([a-z\d])(?=[A-Z])/g, "$1 ").toLowerCase());

/** What a script of this name checks: `test:unit` a test, `test:types` a type check. */
function checkOfName(name: string): Check | null {
  const lower = name.toLowerCase();
  if (Object.hasOwn(WHOLE_NAMES, lower)) return { kind: WHOLE_NAMES[lower]!, zeroPasses: true };
  // `bun test.ts` runs that file, and `make test.o` compiles one.
  if (/\.(?:[cm]?[jt]sx?|py|rb|php|sh|c|cc|cpp|o|a|so|exe)$/.test(lower)) return null;
  if (TOOL_NAMES.has(lower)) return { kind: "test", zeroPasses: true };
  // `type-check:web`
  const [start, ...later] = name.replace(/^type-?check\b/i, "typecheck").split(/[:\-_./]+/);
  const first = start!.toLowerCase();
  let kind = Object.hasOwn(NAMED_KINDS, first) ? NAMED_KINDS[first]! : null;
  // `types` and `types:api` are as often the script that writes them.
  if (kind === null || (first === "types" && later[0]?.toLowerCase() !== "strict")) return null;
  // Of these the name does not say whether the script checks, or readies what does.
  const unsure = first === "types" || /:tools(?=:|$)/.test(lower);
  for (const written of later) {
    const part = written.toLowerCase();
    if (unsure && part === "tools") continue;
    const other = partsOf(written).filter((word) => OTHER_WORK_PARTS.has(word));
    if (other.some((word) => !(kind === "build" && BUILT_PARTS.has(word)))) return null;
    // `test:types` checks types, but `lint:tests` lints.
    if (kind === "test" && Object.hasOwn(NAMED_KINDS, part)) kind = NAMED_KINDS[part]!;
  }
  return { kind, zeroPasses: !unsure && !later.some((part) => partsOf(part).some((word) => PARTIAL_PARTS.has(word))) };
}

/** Options that ask any tool for something else than its check. */
const NO_CHECK = set(
  `--help -h --version --watch --watchAll --ui --list --listTests --list-tests --collect-only
   --co --dry-run --dry --init --showConfig --show-config --print-config --clearCache --notest
   --collectTests --lsp --mcp`,
);
/** Options with which a script or tool ends with 0 when it found nothing to do. */
const MAY_BE_EMPTY = set(
  `--if-present --passWithNoTests --pass-with-no-tests --onlyChanged --changed --changedSince
   --changedFilesWithAncestor --sinceLastRun --require-pragma
   --lastCommit --findRelatedTests --onlyFailures --only-failures --only-changed --last-failed
   --affected --since --staged --testNamePattern -t --grep -g --fgrep --filter
   --allow-empty-input --no-error-on-unmatched-pattern --no-errors-on-unmatched
   --pass-on-no-patterns`,
);

/** ESLint without the project's rules, and without a word on others, finds nothing. */
const NO_LINT_RULES =
  /^(?!.*(?:^| )(?:-c|--config|--rule)[= ]).*(?:^| )--(?:no-(?:config-lookup|eslintrc)(?:=true)?|(?:config-lookup|eslintrc)=false)(?: |$)/;

const WATCHES_OR_LISTS = set("-w -l");

/** A script behind a name: the tool in it is not known, so every tool's options count. */
function scriptStep(name: Word | undefined, args: readonly Word[], mayBeEmpty = false): Step {
  if (name === undefined || !name.literal) return OTHER;
  const found = checkOfName(name.text);
  // npm prints its own version for a `-v`, and so does many a tool that is passed one.
  if (found === null || has(args, NO_CHECK) || hasExactly(args, set("-v -V --exit-zero"))) return OTHER;
  const dashes = args.findIndex(({ text }) => text === "--");
  if (dashes !== -1 && has(args.slice(dashes), WATCHES_OR_LISTS)) return OTHER;
  const empty =
    mayBeEmpty || has(args, MAY_BE_EMPTY) || has(args, set("-o -f --shard --testmon --benchmark-only --fix-dry-run")) ||
    hasExactly(args, set("-run")) || NO_LINT_RULES.test(textOf(args));
  return check(found.kind, found.zeroPasses && !empty);
}

/** What the value of `ARGS="-run Name"` or `TESTOPTS=--name=x`, mostly handed on, does to a check. */
function handedOn(word: Word): "nothing" | "part" | undefined {
  const given = words(word.text.slice(word.text.indexOf("=") + 1)).map((text) => ({ ...word, text }));
  if (has(given, NO_CHECK)) return "nothing";
  // `RUN=TestParse` is a name that may fit no test. A file that is not there is an error.
  if (/^(?:(?:RUN|K|FILTER|PATTERN|ONLY)=.|(?:TESTS?|T|NAME|CASE)=[^/.]+$)/.test(word.text)) return "part";
  const filters = set("-run -k --name -e --example");
  // `-n` is a name to minitest and a number of workers to pytest.
  const named = word.text.startsWith("TESTOPTS=") && has(given, set("-n"));
  return named || has(given, MAY_BE_EMPTY) || NO_LINT_RULES.test(textOf(given)) || hasExactly(given, filters) ? "part" : undefined;
}

/** Several names in one command (`make lint test`): 0 passes each, a failure is anyone's. */
function namesStep(
  names: readonly Word[],
  mayBeEmpty: boolean,
  of: (name: string) => Check | null = checkOfName,
): Step {
  if (names.length === 0 || names.some((name) => !name.literal)) return OTHER;
  const checks: Check[] = [];
  let otherWork = false;
  for (const { text } of names) {
    const found = of(text);
    if (found === null) otherWork = true;
    else checks.push({ ...found, zeroPasses: found.zeroPasses && !mayBeEmpty });
  }
  return checks.length === 0 ? OTHER : { type: "check", checks, otherWork, replaces: false };
}

// Programs that are a check themselves.

interface Tool {
  kind: VerificationCheckKind;
  /** The first operand has to be one of these. */
  needs?: ReadonlySet<string>;
  /** With one of these as first operand it does something else. */
  not?: ReadonlySet<string>;
  /** It only checks with one of these options. */
  only?: ReadonlySet<string>;
  noCheck?: ReadonlySet<string>;
  /** The same for a tool that takes long options in any case, with one dash or two. */
  noCheckAnyCase?: ReadonlySet<string>;
  mayBeEmpty?: ReadonlySet<string>;
  /** The same for options that do so only with some values, in the words joined with blanks. */
  emptyWith?: RegExp;
  /** Without this option it ends with 0 when it found nothing to check. */
  emptyUnless?: string;
  otherCodes?: readonly number[];
  /** It takes the first letters of a long option for the option. */
  abbreviates?: true;
  /** Its long options have one dash, so letters behind a dash are never several options. */
  oneDash?: true;
}

const WATCHES = set("-w --watch");
const TSC: Tool = {
  kind: "typecheck",
  oneDash: true,
  noCheckAnyCase: set(
    `help h ? all version v init showconfig listfilesonly nocheck watch w clean generatetrace dry d
     lsp api`,
  ),
};
const VITEST: Tool = {
  kind: "test",
  not: set("watch dev list bench init complete"),
  noCheck: set("-v -w --standalone --mergeReports --merge-reports --listTags"),
  mayBeEmpty: set("--tagsFilter --dangerouslyIgnoreUnhandledErrors"),
};
const PYTEST: Tool = {
  kind: "test",
  noCheck: set(
    `-V --fixtures --fixtures-per-test --funcargs --markers --setup-plan --setup-only
     --cache-show --collectonly --dead-fixtures --generate-missing`,
  ),
  mayBeEmpty: set("--suppress-no-test-exit-code --suppress-tests-failed-exit-code --testmon --benchmark-only"),
  emptyWith: /(?:^|[ =]|-o)addopts=/,
  otherCodes: [4, 5],
};
const TOOLS: Readonly<Record<string, Tool>> = {
  vitest: VITEST,
  jest: {
    kind: "test",
    noCheck: set("-v --clear-cache"),
    mayBeEmpty: set("-o -f --testFailureExitCode --test-name-pattern"),
    emptyWith: /"(?:testFailureExitCode|passWithNoTests)"/,
  },
  pytest: PYTEST,
  "py.test": PYTEST,
  mocha: { kind: "test", not: set("init"), noCheck: set("-V -w --list-files --list-reporters --list-interfaces --pass-on-failing-test-suite"), mayBeEmpty: set("-f --delay") },
  ava: { kind: "test", not: set("reset-cache debug"), noCheck: WATCHES, mayBeEmpty: set("-m --match") },
  jasmine: { kind: "test", not: set("init examples version enumerate"), noCheck: set("-v") },
  rspec: {
    kind: "test",
    noCheck: set("-v --bisect"),
    mayBeEmpty: set("-e --example --example-matches --tag --failure-exit-code --failure-exit -n --next-failure -P --pattern -E --exclude-pattern"),
    emptyWith: /\[[\d:,]+\]|--error-exit-code[= ]0/,
  },
  phpunit: {
    kind: "test",
    abbreviates: true,
    noCheck: set("--list-test-files --list-groups --list-suites --list-tests-xml --generate-configuration --migrate-configuration --warm-coverage-cache --atleast-version --check-version"),
    mayBeEmpty: set("--group --testsuite --exclude-group --exclude-testsuite --exclude-filter --covers --uses"),
  },
  pest: { kind: "test", not: set("init"), noCheck: set("--todos --list-test-files --type-coverage"), mayBeEmpty: set("--group --testsuite --dirty") },
  bats: { kind: "test", noCheck: set("-c --count -v"), mayBeEmpty: set("-f --negative-filter --filter-tags --filter-status") },
  ctest: {
    kind: "test",
    emptyUnless: "--no-tests=error",
    noCheck: set("-N --show-only --print-labels --build-and-test -T -M -H"),
    mayBeEmpty: set("-R -L -E -I -LE --tests-regex --label-regex --rerun-failed"),
  },
  playwright: { kind: "test", needs: set("test"), noCheck: set("--debug --ui-port --ui-host"), mayBeEmpty: set("--shard --test-list --test-list-invert") },
  cypress: { kind: "test", needs: set("run") },
  tsc: TSC,
  "vue-tsc": TSC,
  tsgo: TSC,
  "svelte-check": { kind: "typecheck", mayBeEmpty: set("--no-tsconfig") },
  mypy: { kind: "typecheck", abbreviates: true, noCheck: set("-V --dump-graph"), mayBeEmpty: set("--shadow-file"), otherCodes: [2] },
  pyright: { kind: "typecheck", noCheck: set("-w --createstub --verifytypes"), otherCodes: [2, 3, 4] },
  basedpyright: { kind: "typecheck", noCheck: set("-w --createstub --writebaseline"), otherCodes: [2, 3, 4] },
  tsd: { kind: "typecheck" },
  phpstan: { kind: "typecheck", needs: set("analyse analyze"), noCheck: set("-b --generate-baseline -V") },
  psalm: { kind: "typecheck", noCheck: set("--set-baseline --update-baseline --clear-cache --alter -v") },
  ty: { kind: "typecheck", needs: set("check"), noCheck: set("--add-ignore"), emptyWith: /--ignore[= ]all\b/, otherCodes: [2, 101] },
  eslint: {
    kind: "lint",
    noCheck: set("-v --env-info --inspect-config"),
    mayBeEmpty: set("--suppress-all --suppress-rule --stdin --fix-dry-run"),
    emptyWith: NO_LINT_RULES,
    otherCodes: [2],
  },
  oxlint: { kind: "lint", noCheck: set("--rules -V --lsp") },
  // 2 is what stylelint ends with when it found a problem.
  stylelint: { kind: "lint", noCheck: set("-v"), mayBeEmpty: set("--suppress --stdin"), otherCodes: [1, 64, 78] },
  xo: { kind: "lint", mayBeEmpty: set("--stdin") },
  standard: { kind: "lint", noCheck: set("-v"), mayBeEmpty: set("--stdin") },
  flake8: { kind: "lint", abbreviates: true, noCheck: set("--bug-report") },
  pylint: { kind: "lint", abbreviates: true, noCheck: set(
      `--list-msgs --list-msgs-enabled --list-groups --list-extensions --list-conf-levels
       --help-msg --long-help --generate-rcfile --generate-toml-config`,
    ), emptyWith: /(?:^| )--fail-under[= ](?:-[\d.]+|0*(?:\.0*)?)(?: |$)/, otherCodes: [32] },
  rubocop: {
    kind: "lint",
    noCheck: set("-v -V -L -x --fix-layout --lsp --list-target --list-enabled-cops-for --list-target-files --auto-gen-config --regenerate-todo --show-cops --explain --start-server --stop-server --restart-server --server-status --show-docs-url"),
    mayBeEmpty: set("--fail-level --disable-all-cops --only-recognized-file-types"),
    otherCodes: [2],
  },
  standardrb: { kind: "lint", noCheck: set("-v --lsp --generate-todo") },
  shellcheck: { kind: "lint", abbreviates: true, noCheck: set("-V --list-optional"), otherCodes: [2, 3, 4] },
  staticcheck: { kind: "lint", noCheck: set("-version -explain -list-checks -merge --version --explain --list-checks --merge -matrix --matrix -debug.version"), emptyWith: /(?:^| )--?(?:(?:fail|checks)[= ](?:none|-all)?|f[= ](?:sarif|binary))(?: |$)/, oneDash: true },
  swiftlint: { kind: "lint", noCheck: set("--fix --autocorrect"), mayBeEmpty: set("--lenient"), not: set("help autocorrect version rules docs generate-docs baseline reporters") },
  "golangci-lint": {
    kind: "lint",
    needs: set("run"),
    mayBeEmpty: set("--issues-exit-code --new --new-from-rev --new-from-merge-base --new-from-patch -n"),
    otherCodes: [2, 3, 4, 5, 6, 7],
  },
  biome: { kind: "lint", needs: set("check lint ci"), noCheck: set("-V"), mayBeEmpty: set("--skip-parse-errors"), emptyWith: /--linter-enabled[= ]false/ },
  black: { kind: "lint", only: set("--check"), otherCodes: [2, 123] },
  isort: { kind: "lint", only: set("--check --check-only -c"), abbreviates: true, noCheck: set("--show-files --show-settings -V --vn --version-number") },
  prettier: {
    kind: "lint",
    only: set("--check -c --list-different -l"),
    noCheck: set("--write -w -v --find-config-path --file-info --support-info"),
    mayBeEmpty: set("--stdin-filepath"),
    otherCodes: [2],
  },
  webpack: { kind: "build", not: set("serve s server watch w init info i version configtest c help h"), noCheck: set("-w -v") },
  rollup: { kind: "build", noCheck: set("-w -v") },
  tsup: { kind: "build", noCheck: set("-w -v") },
  esbuild: { kind: "build", noCheck: set("--serve --servedir") },
  vite: { kind: "build", needs: set("build"), noCheck: set("-w") },
  next: { kind: "build", needs: set("build") },
  nuxt: { kind: "build", needs: set("build") },
  astro: { kind: "build", needs: set("build") },
};

const VALUES = set("-c --config -r --root -p --project --reporter");
const LINT_VALUES = set(
  `--config --max-warnings --ext --format -f --log-level --loglevel --ignore-path --ignore-pattern
   --rule --parser --plugin --cache-location --stdin-filename`,
);
const EXIT_ZERO = set("--exit-zero");

function toolStep(name: string, args: readonly Word[]): Step | null {
  if (!Object.hasOwn(TOOLS, name)) return null;
  const tool = TOOLS[name]!;
  // `-c` checks for the tools that have to be asked for it.
  const first = operands(args, tool.only?.has("-c") ? set("--config") : VALUES)[0];
  const says = (options: ReadonlySet<string>): boolean =>
    tool.oneDash ? hasExactly(args, options) : has(args, options, tool.abbreviates);
  if (tool.needs !== undefined && !(first?.literal && tool.needs.has(first.text))) return OTHER;
  if (first !== undefined && tool.not?.has(first.text)) return OTHER;
  if (tool.only !== undefined && !hasExactly(args, tool.only)) return OTHER;
  if (says(NO_CHECK) || (tool.noCheck !== undefined && says(tool.noCheck))) return OTHER;
  if (
    tool.noCheckAnyCase !== undefined &&
    args.some(({ text }) => {
      const [, long] = /^--?([a-z?]+)/i.exec(text) ?? [];
      return long !== undefined && tool.noCheckAnyCase!.has(long.toLowerCase());
    })
  ) {
    return OTHER;
  }
  // It installs the stubs an earlier run asked for, and checks only what it is given.
  if (name === "mypy" && first === undefined && has(args, set("--install-types"))) return OTHER;
  // With these a finding ends with 0 as well, so another code is no finding.
  if (says(EXIT_ZERO)) return OTHER;
  const empty =
    (tool.emptyUnless !== undefined && !args.some(({ text }) => text === tool.emptyUnless)) ||
    says(MAY_BE_EMPTY_OF[name] ?? MAY_BE_EMPTY) ||
    (tool.mayBeEmpty !== undefined && says(tool.mayBeEmpty)) ||
    tool.emptyWith?.test(textOf(args)) === true ||
    (name === "vitest" && first?.text === "related") ||
    // Versions of these end with 0 when they are given no file, as a list that
    // the shell fills in can turn out.
    (/^(?:eslint|prettier|stylelint)$/.test(name) && operands(args, LINT_VALUES).length === 0) ||
    (tool.kind === "lint" &&
      args.some(({ substitution, parameter }) => substitution || parameter !== undefined) &&
      !operands(args, LINT_VALUES).some(({ literal }) => literal));
  return check(tool.kind, !empty, tool.otherCodes);
}

/** Tools that use a letter of the shared list for something else. */
const MAY_BE_EMPTY_OF: Readonly<Record<string, ReadonlySet<string>>> = Object.fromEntries(
  words(
    `pytest py.test tsc vue-tsc tsgo mypy eslint webpack rollup esbuild golangci-lint playwright
     rubocop pylint flake8 bats mocha black`,
  ).map((name) => [
    name,
    new Set([...MAY_BE_EMPTY].filter((option) => {
      if (name === "bats" && option === "--filter") return true;
      if (name === "mocha") return option !== "-t";
      return !words("-t -g --filter").includes(option);
    })),
  ]),
);

type Handler = (args: readonly Word[]) => Step;

// JavaScript package managers.

const NPM_FLAGS = set(
  `--silent -s --workspaces -ws --include-workspace-root --if-present --yes -y --no-audit
   --no-fund --foreground-scripts --offline --prefer-offline -r --recursive --parallel --stream
   --aggregate-output --no-bail --no-color --color -q --quiet`,
);

/** What `pnpm <word>` and `yarn <word>` run: a program of the project, or a script. */
function scriptOrProgram(args: readonly Word[], mayBeEmpty: boolean): Step {
  const [name, ...rest] = args;
  if (name === undefined || !name.literal) return OTHER;
  if (/^(?:turbo|nx|lerna)$/.test(name.text)) return weaken(HANDLERS[name.text]!(rest), mayBeEmpty);
  if (Object.hasOwn(TOOLS, name.text)) return weaken(toolStep(name.text, rest)!, mayBeEmpty);
  return passingOn(name, rest, mayBeEmpty);
}

/** A script whose runner hands on every option behind its name. */
function passingOn(name: Word | undefined, rest: readonly Word[], mayBeEmpty: boolean): Step {
  return has(rest, WATCHES_OR_LISTS) ? OTHER : scriptStep(name, rest, mayBeEmpty);
}

function weaken(step: Step, mayBeEmpty: boolean): Step {
  if (step.type !== "check" || !mayBeEmpty) return step;
  return { ...step, checks: step.checks.map((found) => ({ ...found, zeroPasses: false })) };
}

function npm(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(NPM_FLAGS, set("-w --workspace --prefix -C --loglevel"))) return OTHER;
  // It answers these itself and starts no script.
  if (has(beforeDashes(all), set("-H -? --versions --usage"))) return OTHER;
  const command = args.next();
  switch (command?.text) {
    case "test":
    case "t":
    case "tst":
      return scriptStep({ ...command, text: "test" }, all);
    case "run":
    case "run-script":
    case "rum": {
      if (!args.options(NPM_FLAGS, set("-w --workspace --prefix -C --loglevel"))) return OTHER;
      const name = args.next();
      return scriptStep(name, name === undefined ? [] : all);
    }
    case "exec":
    case "x":
      return npmExec(args.rest());
    default:
      return OTHER;
  }
}

/** npm keeps every option in front of a `--` for itself, also behind the program's name. */
function npmExec(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(NPX.flags!, NPX.values!)) return OTHER;
  const command = args.rest();
  if (all[all.length - command.length - 1]?.text === "--") return stepOf(command);
  const own = beforeDashes(command);
  // `-c` and `-p` are npm's too, and change what is started.
  if (own.some(({ text }) => /^-[^-]|^--(?:call|package|help|version)(?:=|$)/.test(text))) return OTHER;
  return stepOf([
    ...own.filter(({ text }) => !text.startsWith("--")),
    ...command.slice(own.length + 1),
  ]);
}

function pnpm(all: readonly Word[]): Step {
  const args = new Args(all);
  const flags = new Set([...NPM_FLAGS, "-w", "--workspace-root"]);
  const values = set("--filter -F -C --dir --reporter --workspace-concurrency --filter-prod");
  if (!args.options(flags, values)) return OTHER;
  const command = args.next();
  if (command === undefined || !command.literal) return OTHER;
  // A filter that matches no package, or packages without the script, end with 0.
  const mayBeEmpty = has(
    beforeDashes(all),
    set("--filter -F --filter-prod -r --recursive --no-bail --parallel --if-present"),
  );
  switch (command.text) {
    case "t":
    case "test":
      return passingOn({ ...command, text: "test" }, args.rest(), mayBeEmpty);
    case "run":
    case "run-script": {
      if (!args.options(flags, values)) return OTHER;
      const name = args.next();
      return passingOn(name, args.rest(), mayBeEmpty);
    }
    case "exec":
    case "dlx":
      return weaken(run(args, NPX), mayBeEmpty);
    default:
      return scriptOrProgram([command, ...args.rest()], mayBeEmpty);
  }
}

function yarn(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(set("--silent -s"), set("--cwd"))) return OTHER;
  const command = args.next();
  if (command === undefined || !command.literal) return OTHER;
  switch (command.text) {
    case "run": {
      if (!args.options(set("--silent -s -T -B"), set(""))) return OTHER;
      return scriptOrProgram(args.rest(), false);
    }
    case "exec":
    case "dlx":
      return run(args, NPX);
    case "workspace":
      args.next();
      return yarn(args.rest());
    case "workspaces": {
      const verb = args.next()?.text;
      const flags = set("-A -p -i -v -t -R -W --all --parallel --interlaced --verbose --topological --topological-dev -pt -Ap -Apt -Apv");
      if (verb !== "foreach" && verb !== "run") return OTHER;
      if (!args.options(flags, set("--include --exclude --from -j --jobs"))) return OTHER;
      return weaken(yarn(args.rest()), true);
    }
    default:
      return scriptOrProgram([command, ...args.rest()], false);
  }
}

function bun(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(set("--bun --silent -b"), set("--cwd --filter -F"))) return OTHER;
  const mayBeEmpty = has(all, set("--filter -F"));
  const command = args.next();
  if (command === undefined || !command.literal) return OTHER;
  switch (command.text) {
    case "test":
      return passingOn(command, args.rest(), mayBeEmpty || has(args.rest(), set("--only")));
    case "build":
      return has(all, NO_CHECK) ? OTHER : check("build");
    case "run":
      if (!args.options(set("--bun --silent -b"), set("--cwd --filter -F"))) return OTHER;
      // Before 1.5, `bun --cwd web run test` only prints how to use `bun run`.
      return scriptOrProgram(args.rest(), mayBeEmpty || all.slice(0, all.indexOf(command)).some(({ text }) => text === "--cwd"));
    case "x":
      return run(args, NPX);
    default:
      return scriptOrProgram([command, ...args.rest()], mayBeEmpty);
  }
}

function node(all: readonly Word[]): Step {
  const args = new Args(all);
  let tests = false;
  let mayBeEmpty = false;
  for (;;) {
    const word = args.peek();
    if (word === undefined || !word.text.startsWith("-")) break;
    args.next();
    const [option] = word.text.split("=");
    if (/^(?:-e|-p|-pe|-c|--eval|--print|--check|-v|--version|-h|--help|--watch)$/.test(option!)) {
      return OTHER;
    }
    if (option === "--run") {
      const name = word.text.includes("=") ? { ...word, text: word.text.slice(6) } : args.next();
      return scriptStep(name, args.rest());
    }
    if (option === "--test") tests = true;
    if (/^--test-(?:only|name-pattern|skip-pattern|update-snapshots|shard)$/.test(option!)) mayBeEmpty = true;
    const takesValue =
      /^(?:-r|--require|--import|--loader|--experimental-loader|--env-file|-C|--conditions)$|^--test-(?:name-pattern|skip-pattern|reporter|reporter-destination|concurrency|timeout|shard|isolation)$/;
    if (word.text === option && takesValue.test(option!)) args.next();
  }
  const file = args.peek();
  if (tests) {
    // It ends with 0 when it finds no file, by itself or with a pattern.
    const pattern = args.rest().some(({ text }) => /[*?[{]/.test(text));
    return check("test", file?.literal === true && !mayBeEmpty && !pattern);
  }
  if (file?.literal && /(?:^|\/)node_modules\//.test(file.text)) {
    args.next();
    return programStep(file.text, args.rest());
  }
  return OTHER;
}

function deno(args: readonly Word[]): Step {
  const [command, ...rest] = args;
  if (has(rest, NO_CHECK) || has(rest, set("--no-run"))) return OTHER;
  switch (command?.text) {
    case "test":
      return check("test", !has(rest, set("--filter --permit-no-files --changed --related --shard")));
    case "check":
      return has(rest, set("--doc-only")) ? OTHER : check("typecheck");
    case "lint":
      if (has(rest, set("--rules"))) return OTHER;
      return check("lint", !has(rest, set("--permit-no-files")));
    case "fmt":
      return hasExactly(rest, set("--check")) ? check("lint") : OTHER;
    case "task":
      return scriptStep(rest[0], rest.slice(1));
    default:
      return OTHER;
  }
}

// Build tools and the other languages.

function targetCheck(name: string): Check | null {
  if (name === "all") return { kind: "build", zeroPasses: true };
  // `make check` runs the tests of a GNU project and the linters of most others.
  const found = checkOfName(name);
  // `test_parser` and `tests/a` are programs that it only builds.
  return found?.kind !== "build" && /[_/]/.test(name) ? null : found;
}

/** Targets of the files that CMake and others write, where a target is mostly a program. */
function nativeTarget(name: string): Check | null {
  const found = targetCheck(name);
  return found?.kind === "test" && name !== "test" ? null : found;
}

function make(all: readonly Word[]): Step {
  if (has(all, NO_CHECK)) return OTHER;
  const targets: Word[] = [];
  let jobs = false;
  let ignoresErrors = false;
  let skips = false;
  for (let index = 0; index < all.length; index += 1) {
    const { text } = all[index]!;
    if (/^(?:MAKEFLAGS=|DRY_?RUN=(?!(?:0|false|no)?$))/.test(text) || /^-(?:n|q|t|p|v)$|^--(?:just-print|recon|question|touch|print-data-base)$/.test(text)) return OTHER;
    // What it is told to take for made already may be the check itself.
    if (/^-[oW]/.test(text)) skips = true;
    if (text === "-i" || text === "--ignore-errors") ignoresErrors = true;
    else if (/^-j\d*$|^--jobs(?:=|$)/.test(text)) {
      jobs = true;
      const value = all[index + 1];
      if (/^(?:-j|--jobs)$/.test(text) && value !== undefined && (!value.literal || /^\d+$/.test(value.text))) index += 1;
    } else if (/^-(?:C|f|I|l|o|W)$|^--(?:directory|file|makefile)$/.test(text)) index += 1;
    else if (/^-(?:[skBrRews]+|[CfI].+)$|^--(?:silent|quiet|keep-going|always-make|no-print-directory|output-sync|warn-undefined-variables|directory=.+|file=.+)/.test(text)) continue;
    else if (text.startsWith("-")) return OTHER;
    else if (!/^\w+[:+?]?=/.test(text)) targets.push(all[index]!);
    else {
      const given = handedOn(all[index]!);
      if (given === "nothing") return OTHER;
      if (given === "part") skips = true;
    }
  }
  // Without a target it makes the first one, which is `help` as often as the program.
  if (targets.length === 0) return jobs ? check("build", !ignoresErrors) : OTHER;
  return namesStep(targets, ignoresErrors || skips, targetCheck);
}

/** `just`, `task`, `rake` and `composer`: one name, the rest belongs to it. */
const recipe =
  (
    values: ReadonlySet<string>,
    noCheck: ReadonlySet<string>,
    { verbs, takesWords = false }: { verbs?: ReadonlySet<string>; takesWords?: boolean } = {},
  ): Handler =>
  (all) => {
    const args = new Args(all);
    if (has(beforeDashes(all), noCheck)) return OTHER;
    if (!args.options(set("-q --quiet -s --silent --trace -v --verbose"), values)) return OTHER;
    const first = args.next();
    const name = first !== undefined && verbs?.has(first.text) === true ? args.next() : first;
    // Another word is a second task or an argument, and nothing here can tell which.
    const others = args.rest().filter(({ text }) => !text.startsWith("-") && !text.includes("="));
    const more = others.length > 0;
    const given = args.rest().filter(({ text }) => /^\w+=/.test(text)).map(handedOn);
    if (given.includes("nothing")) return OTHER;
    // `just test parser` can hand on a filter that fits no test.
    const part = takesWords && others.some(({ text }) => checkOfName(text) === null);
    const step = scriptStep(name, args.rest(), part || given.includes("part"));
    return more && step.type === "check" ? { ...step, otherWork: true } : step;
  };

function turbo(given: readonly Word[]): Step {
  // Its own `--ui` only says how the output looks.
  const all = given.filter(
    ({ text }, index) => !/^--ui(?:=|$)/.test(text) && !(given[index - 1]?.text === "--ui" && /^(?:tui|stream)$/.test(text)),
  );
  if (has(all, NO_CHECK) || has(all, set("--graph"))) return OTHER;
  const names = operands(all, set("--filter -F --concurrency --cache-dir --env-mode --output-logs --log-order --log-prefix --cwd --team --token --api --cache --cache-workers --remote-cache-timeout"));
  if (names[0]?.text === "run") names.shift();
  else if (/^(?:ls|docs|devtools|completion|prune|query|boundaries|watch|gen|generate|info|login|link|telemetry|daemon|scan)$/.test(names[0]?.text ?? "")) return OTHER;
  return namesStep(
    names,
    has(all, set("--filter -F --affected --since --single-package")) || has(all.slice(beforeDashes(all).length), MAY_BE_EMPTY),
  );
}

function nx(all: readonly Word[]): Step {
  if (has(all, set("--help --version --graph --watch --dry-run"))) return OTHER;
  // `nx lint app --force` ends with 0 whatever it finds.
  const forced =
    has(all, set("--force --testFile")) ||
    all.some((word) => word.text.startsWith("--args=") && handedOn(word) !== undefined);
  const [command, project] = operands(all, set("-c --configuration --base --head --parallel -p --projects --exclude"));
  if (command === undefined || !command.literal) return OTHER;
  if (command.text === "run") {
    const target = project?.text.split(":")[1];
    return project === undefined || target === undefined
      ? OTHER
      : scriptStep({ ...project, text: target }, all, forced);
  }
  if (command.text === "run-many" || command.text === "affected") {
    const names: Word[] = [];
    all.forEach((word, index) => {
      const joined = /^(?:-t|--targets?)=(.+)$/.exec(word.text)?.[1];
      if (joined !== undefined) names.push(...joined.split(",").map((text) => ({ ...word, text })));
      else if (/^(?:-t|--targets?)$/.test(word.text)) {
        for (let next = index + 1; next < all.length && !all[next]!.text.startsWith("-"); next += 1) {
          names.push(...all[next]!.text.split(",").map((text) => ({ ...all[next]!, text })));
        }
      }
    });
    return namesStep(names, true);
  }
  // Without `--all` it looks only at the files that changed.
  const changed = command.text === "format:check" && !hasExactly(all, set("--all"));
  return scriptStep(command, all.filter((word) => word !== command), changed || forced);
}

/** `go vet -assign` asks for that analyzer alone, `-json` and `-fix` end with 0 for a finding. */
const ONE_ANALYZER = /^-(?!(?:v|x|a|race|mod|tags|p|c|trimpath|vettool|ldflags|gcflags|overlay|buildvcs)(?:=|$))[a-z]+(?:=true)?$/;
function go(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(set(""), set("-C"))) return OTHER;
  const command = args.next()?.text;
  // One or two dashes, and `-test.run` for `-run`, are the same to it.
  const rest = args.rest().map((word) => ({ ...word, text: word.text.replace(/^--?(?:test\.)?/, "-") }));
  if (hasExactly(rest, set("-n -h -help"))) return OTHER;
  if (command === "build") return check("build");
  if (command === "vet") {
    return hasExactly(rest, set("-flags -V")) ? OTHER : check("lint", !rest.some(({ text }) => ONE_ANALYZER.test(text)));
  }
  if (command !== "test" || hasExactly(rest, set("-c -list"))) return OTHER;
  // `-run '^$' -bench .` measures and runs no test.
  const plain = textOf(rest);
  if (/(?:^| )(?:\^\$|-run=\^\$|-count[= ]0)(?: |$)/.test(plain)) return OTHER;
  return check("test", !hasExactly(rest, set("-run -skip -exec -testify.m")) && !/(?:^| )-ginkgo\.(?!v|no-color|trace)/.test(plain));
}

const CARGO_VALUES = set(
  `-p --package --test --bin --example --bench --features -F -j --jobs --target --profile
   --manifest-path --color --message-format --exclude --target-dir --config -Z -E --filter-expr`,
);
function cargo(all: readonly Word[]): Step {
  const args = new Args(all[0]?.text.startsWith("+") ? all.slice(1) : all);
  if (!args.options(set("--locked --offline --frozen -q --quiet -v"), CARGO_VALUES)) return OTHER;
  const command = args.next()?.text;
  const rest = args.rest();
  if (has(rest, set("--help -h --list --no-run --version -V --explain --unit-graph"))) return OTHER;
  // It ends with 1 for options it does not know, and with 101 when the work failed. A
  // missing package is 101 too, which nothing here can tell apart.
  const codes = [1];
  switch (command) {
    case "test":
    case "t": {
      const dashes = rest.findIndex(({ text }) => text === "--");
      const inner = dashes === -1 ? [] : rest.slice(dashes + 1);
      const filtered =
        operands(rest, CARGO_VALUES).length > 0 ||
        operands(inner, set("--test-threads --skip --color --format -Z")).length > 0 ||
        has(rest.slice(0, dashes === -1 ? undefined : dashes), set("--doc --bin --bins --example --examples --bench --benches")) ||
        has(inner, set("--ignored --skip --bench"));
      return check("test", !filtered, codes);
    }
    case "nextest":
      return rest[0]?.text === "run" ? check("test", !has(rest, set("--no-tests")), [4]) : OTHER;
    case "build":
    case "b":
      return check("build", true, codes);
    case "check":
    case "c":
      return check("typecheck", true, codes);
    case "clippy":
      // With `--fix` it ends with 0 also when findings stay that it cannot repair.
      if (/(?:^| )(?:-[WADF]|--(?:warn|allow|deny|forbid)) ?=?help(?: |$)/.test(textOf(rest))) return OTHER;
      return check("lint", !has(rest, set("--fix")) && !/--cap-lints[= ](?:allow|warn)/.test(textOf(rest)), codes);
    case "fmt":
      return hasExactly(rest, set("--check")) ? check("lint") : OTHER;
    default:
      return OTHER;
  }
}

const MAVEN_VALUES = set("-T -pl -P -f -s -gs -l -rf --projects --file --settings --threads --activate-profiles");
function maven(given: readonly Word[]): Step {
  // `-D name=value` is one option in two words.
  const all = given.flatMap((word, index) => {
    const defines = (at: number): boolean => /^(?:-D|--define)$/.test(given[at]?.text ?? "");
    if (defines(index - 1)) return [];
    const value = defines(index) ? given[index + 1] : undefined;
    if (word.text.startsWith("--define=")) return [{ ...word, text: `-D${word.text.slice(9)}` }];
    return value === undefined ? [word] : [{ ...value, text: `-D${value.text}` }];
  });
  if (hasExactly(all, set("-h --help -v --version"))) return OTHER;
  const option = (pattern: RegExp): boolean => all.some(({ text }) => pattern.test(text));
  if (option(/^-Dmaven\.main\.skip(?:=true)?$/)) return OTHER;
  const skipsTests = option(/^-D(?:skipTests|maven\.test\.skip(?:\.exec)?)(?:=true)?$/i);
  const neverFails =
    option(/^(?:-fn|--fail-never)$/) ||
    option(/^-Dmaven\.compiler\.failOnError=false$/) || option(/^-Dmaven\.test\.failure\.ignore(?:=true)?$/i);
  const parentOnly = option(/^(?:-N|--non-recursive)$/);
  const goals = operands(all, MAVEN_VALUES).filter(({ text }) => text !== "clean");
  if (goals.some(({ literal }) => !literal)) return OTHER;
  const names = goals.map(({ text }) => text);
  const mayBeEmpty =
    neverFails ||
    // Names that many a `pom.xml` gives to the switch that leaves the tests out.
    option(/^-D(?:skip\.?(?:unit\.?tests?|uts?|surefire(?:\.tests)?)|surefire\.skip|quick(?:ly)?)(?:=true)?$/i) ||
    /(?:^| )(?:-P|--activate-profiles)[= ]?\S*(?:skip-?tests|quick|fast)/i.test(textOf(all)) ||
    option(/^-D(?:groups|excludedGroups|surefire\.(?:excludes|includes)(?:File)?)=/) ||
    // A class that is there without the method is no error to it.
    option(/^-Dtest=.*#/) ||
    option(/failIfNo(?:Specified)?Tests=false/) ||
    // Failsafe reports what failed there in `verify`, which this does not reach.
    (names.includes("integration-test") && !names.some((name) => /^(?:verify|install)$/.test(name)));
  const others = names.some((name) => !/^(?:validate|compile|test-compile|test|package|integration-test|verify|install)$/.test(name));
  const step =
    !skipsTests && names.some((name) => /^(?:test|integration-test|verify)$/.test(name))
      ? check("test", !mayBeEmpty && !parentOnly)
      : names.some((name) => /^(?:compile|test-compile|package|install)$/.test(name)) ||
          (skipsTests && names.includes("verify"))
        ? check("build", !neverFails && !parentOnly)
        : OTHER;
  return step.type === "check" ? { ...step, otherWork: others } : step;
}

const GRADLE_VALUES = set(
  `-x --exclude-task -p --project-dir -c -b -I --init-script -g --gradle-user-home --tests --console
   --max-workers --warning-mode`,
);
const GRADLE_FLAGS = set(
  `--no-daemon --daemon --info --debug --warn --quiet --stacktrace --full-stacktrace --scan --no-scan
   --parallel --no-parallel --build-cache --no-build-cache --configuration-cache
   --no-configuration-cache --configure-on-demand --continue --offline --refresh-dependencies
   --rerun-tasks --rerun --profile --no-watch-fs --watch-fs`,
);
function gradle(all: readonly Word[]): Step {
  if (has(all, set("-m --dry-run --test-dry-run --stop --status -h -? --help -v --version -t --continuous --task-graph"))) return OTHER;
  const excluded = all.flatMap(({ text }, index) => {
    const [, joined] = /^(?:-x|--exclude-task=?)(.*)$/.exec(text) ?? [];
    if (joined === undefined) return [];
    return [(joined === "" ? all[index + 1]?.text : joined)?.split(":").pop() ?? ""];
  });
  // The word behind an option of a task (`--configuration compileClasspath`) is no task.
  const unknown = all.some(
    ({ text }, index) =>
      /^--[\w-]+$/.test(text) &&
      !GRADLE_VALUES.has(text) &&
      !GRADLE_FLAGS.has(text) &&
      all[index + 1]?.text.startsWith("-") === false,
  );
  if (unknown) return OTHER;
  const tasks = operands(all, GRADLE_VALUES)
    .filter(({ text }) => !/(?:^|:)clean\w*$/.test(text));
  const filtered = all.some(({ text }) => /RunnerArguments\./.test(text));
  const kindOf = (name: string): Check | null => {
    if (/^(?:build|assemble\w*|compile\w*|bundle\w*|classes|jar|bootJar)$/.test(name)) {
      return { kind: "build", zeroPasses: true };
    }
    if (/^(?:test|check|test[A-Z]\w*UnitTest|connected\w*AndroidTest|(?!(?:(?:un)?install|package|process|merge|generate|lint)[A-Z])\w+Test)$/.test(name)) {
      return excluded.some((other) => /^(?:test|check|compile\w*Test)/.test(other))
        ? null
        : { kind: "test", zeroPasses: true };
    }
    if (/^(?:lint(?!(?:Vital)?(?:Analyze|Report)|Fix)\w*|ktlintCheck|detekt|spotlessCheck|checkstyle\w*)$/.test(name)) {
      return { kind: "lint", zeroPasses: true };
    }
    return null;
  };
  return namesStep(tasks, filtered, (task) => {
    const name = task.split(":").pop()!;
    return excluded.includes(name) ? null : kindOf(name);
  });
}

/** `<program> <subcommand>`: which kind each subcommand is, and what makes it empty. */
const subcommands =
  (
    kinds: Readonly<Record<string, VerificationCheckKind>>,
    mayBeEmpty: ReadonlySet<string> = set(""),
    noCheck: ReadonlySet<string> = set(""),
    /** Words behind the subcommand that make it something else (`swift test list`). */
    not?: RegExp,
    /** Codes that say the tool found nothing or could not begin. */
    codes?: readonly number[],
  ): Handler =>
  ([command, ...rest]) => {
    if (command === undefined || !command.literal || !Object.hasOwn(kinds, command.text)) return OTHER;
    if (has(rest, NO_CHECK) || has(rest, noCheck) || not?.test(rest[0]?.text ?? "")) return OTHER;
    return check(kinds[command.text]!, !has(rest, mayBeEmpty), codes);
  };

const dotnetCommand = subcommands(
  { test: "test", build: "build" },
  set("--filter --ignore-exit-code"),
  set("-version -t -target --target --getProperty --getItem -getProperty -getItem -pp -preprocess -?"),
  undefined,
  [5, 8],
);
/** MSBuild takes `/t:Clean` for `-t:Clean`. */
const dotnet: Handler = (all) =>
  weaken(
    dotnetCommand(all.map((word) => ({
      ...word,
      text: word.text.replace(/^\/(?=t(?:arget)?:|\?$)/i, "-").replace(/^-tl\b/, "--tl"),
    }))),
    /\bIsTestProject=false\b|\bVSTestTestCaseFilter=/i.test(textOf(all)),
  );

function ruff(all: readonly Word[]): Step {
  const [command, ...rest] = all;
  if (has(all, set("--help -h --version -V --watch -w --add-noqa --add-ignore --show-files --show-settings"))) return OTHER;
  if (command?.text === "format") {
    return hasExactly(rest, set("--check --diff")) ? check("lint", true, [2]) : OTHER;
  }
  if (/(?:^| )--(?:extend-)?ignore[= ]ALL(?: |$)/.test(textOf(rest))) return OTHER;
  return command?.text === "check" && !has(rest, set("-e --exit-zero --diff --fix-only"))
    ? check("lint", !has(rest, set("--stdin-filename")) && !/\b(?:fix-only|exit-zero) ?= ?true/.test(textOf(rest)), [2])
    : OTHER;
}

/** `py311` and `py311-django42` run the tests, `py311-lint` and `py311-black` do not. */
function environmentCheck(name: string): Check | null {
  const [found, more] = /^py(?:py)?\d*(?:$|-(.*))/.exec(name) ?? [];
  if (found === undefined) return checkOfName(name);
  if (more === undefined) return { kind: "test", zeroPasses: true };
  const parts = more.split("-");
  if (parts.some((part) => NO_TEST_PARTS.has(part))) return null;
  // Any other word can be a dependency or another task, so it proves no test.
  const known = parts.every((part) => /\d|^(?:cov|xdist|unit|integration|min|max|latest|main)$/.test(part));
  return checkOfName(more) ?? { kind: "test", zeroPasses: known };
}
const NO_TEST_PARTS = set(
  `doc docs style fmt format dev commit pylint linter linters isort black codestyle
   pycodestyle pydocstyle bandit`,
);

/** `tox -e lint`, `nox -s tests`: the environment says what is checked. */
const environments =
  (
    option: RegExp,
    noCheck: ReadonlySet<string>,
    mayBeEmpty: ReadonlySet<string>,
    lists: RegExp,
    { several = false, verbs }: { several?: boolean; verbs?: ReadonlySet<string> },
  ): Handler =>
  (all) => {
    const own = beforeDashes(all).filter(
      // How many `tox` runs at once.
      ({ text }, index) => !(/^(?:auto|all|\d+)$/.test(text) && all[index - 1]?.text === "-p"),
    );
    // Behind `--` stands what the tool inside gets.
    if (has(all, NO_CHECK) || has(own, noCheck)) return OTHER;
    if (own.some(({ text }) => lists.test(text))) return OTHER;
    if (verbs !== undefined) {
      // `tox list` is a command of its own.
      const others = own.filter((_, index) => option.exec(own[index - 1]?.text ?? "")?.[1] !== "");
      const verb = operands(others, set("-e -m -c -x --conf --workdir --root"))[0];
      if (verb !== undefined && !verbs.has(verb.text)) return OTHER;
    }
    const names: Word[] = [];
    let unnamed = false;
    own.forEach((word, index) => {
      const joined = option.exec(word.text)?.[1];
      if (joined === undefined) return;
      const behind = own.slice(index + 1);
      const end = behind.findIndex(({ text }) => text.startsWith("-"));
      const values =
        joined !== ""
          ? [{ ...word, text: joined.replace(/^=/, "") }]
          : behind.slice(0, several ? (end === -1 ? behind.length : end) : 1);
      unnamed ||= values.length === 0;
      for (const value of values) {
        names.push(...value.text.split(",").map((text) => ({ ...value, text })));
      }
    });
    // `nox -s` without a name lists the sessions.
    if (unnamed) return OTHER;
    const empty = has(own, mayBeEmpty);
    if (names.length === 0) return check("test", !empty);
    return namesStep(names, empty, environmentCheck);
  };

function python(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(set("-u -B -I -O -s -E"), set("-X -W"))) {
    // `-m`: the option the loop stopped behind.
    const at = all.findIndex(({ text }) => text === "-m");
    const module = all[at + 1];
    if (at === -1 || !module?.literal || all.slice(0, at).some(({ text }) => /^(?:-c|-i|-h|--help|-V|--version)$/.test(text))) return OTHER;
    const rest = all.slice(at + 2);
    if (module.text === "unittest") {
      return has(rest, NO_CHECK) ? OTHER : check("test", !has(rest, set("-k")) && !rest.some(({ text }) => /\*/.test(text) && !/^test_?\*\.py$/.test(text)), [5]);
    }
    if (module.text === "build") return has(rest, NO_CHECK) ? OTHER : check("build");
    if (module.text === "coverage") return coverage(rest);
    return Object.hasOwn(TOOLS, module.text) || /^(?:ruff|tox|nox)$/.test(module.text)
      ? programStep(module.text, rest)
      : OTHER;
  }
  const file = args.next();
  return file !== undefined && /(?:^|\/)manage\.py$/.test(file.text) ? manage(args.rest()) : OTHER;
}

const manage = subcommands({ test: "test" }, set("-k -p --pattern --tag --exclude-tag"));

function coverage(all: readonly Word[]): Step {
  const module = all.findIndex(({ text }) => text === "-m");
  return all[0]?.text === "run" && module !== -1 && !has(all.slice(0, module), NO_CHECK)
    ? python(all.slice(module))
    : OTHER;
}

const artisan = subcommands(
  { test: "test" },
  set("--filter --group --exclude-group --testsuite --exclude-testsuite --dirty"),
  set("--todos --type-coverage"),
);

function php(all: readonly Word[]): Step {
  const args = new Args(all);
  if (!args.options(set(""), set("-d -c"), /^-d./)) return OTHER;
  const file = args.next();
  if (file?.text === "artisan") return artisan(args.rest());
  return file?.literal && /(?:^|\/)vendor\/bin\//.test(file.text)
    ? programStep(file.text, args.rest())
    : OTHER;
}

function ninja(all: readonly Word[]): Step {
  if (has(all, set("--help --version")) || all.some(({ text }) => /^-v*[tnh]/.test(text))) return OTHER;
  const targets = operands(all, set("-C -f -j -k -l -d -w"));
  return targets.length === 0 ? check("build") : namesStep(targets, false, nativeTarget);
}

function cmake(all: readonly Word[]): Step {
  if (all[0]?.text !== "--build" || has(all, NO_CHECK)) return OTHER;
  // Behind `--` stands what the native tool gets, which can be a target or a dry run.
  const native = all.slice(beforeDashes(all).length + 1);
  if (native.some(({ text }) => !/^(?:-j\d*|\d+|-k|VERBOSE=1)$/.test(text))) return OTHER;
  const at = all.findIndex(({ text }) => text === "--target" || text === "-t");
  if (at === -1) return all.some(({ text }) => text.startsWith("--target=")) ? OTHER : check("build");
  const targets: Word[] = [];
  for (let index = at + 1; index < all.length && !all[index]!.text.startsWith("-"); index += 1) {
    targets.push(all[index]!);
  }
  return namesStep(targets, false, nativeTarget);
}

const XCODE_VALUES = set(
  `-scheme -project -workspace -target -configuration -destination -sdk -arch -toolchain -xcconfig
   -derivedDataPath -resultBundlePath -testPlan -xctestrun -jobs -archivePath -exportPath
   -exportOptionsPlist`,
);
function xcodebuild(all: readonly Word[]): Step {
  if (has(all, set("-list -showBuildSettings -showsdks -version -help -showdestinations -enumerate-tests -showTestPlans -exportArchive -dry-run -n"))) return OTHER;
  const actions = operands(all, XCODE_VALUES).map(({ text }) => text);
  // It ends with 65 when the work failed, and with these when it could not begin.
  const codes = [64, 66, 70];
  if (actions.includes("test") || actions.includes("test-without-building")) {
    // It ends with 0 when no test of the target has that name.
    const some = /(?:^| )-(?:only-testing[: ][^/ ]+\/|skip-testing[: ]|skipUnavailableActions(?: |$))/.test(textOf(all));
    return check("test", !some, codes);
  }
  return actions.includes("build") || actions.includes("build-for-testing") ? check("build", true, codes) : OTHER;
}

const rails = (all: readonly Word[]): Step =>
  /^test(?::(?!prepare$)\w+)?$/.test(all[0]?.text ?? "") && !has(all, NO_CHECK)
    ? check("test", !has(all, set("-n --name")))
    : OTHER;

const flutter = subcommands({ test: "test", build: "build", analyze: "lint" }, set("--name --plain-name -t --tags -x --exclude-tags"), set("--config-only --suggestions"), undefined, [79]);

const zig = subcommands({ test: "test", build: "build" }, set("--test-filter"), set("--list-steps --test-no-exec --fetch"), /^-l$/);

const rake = recipe(set("-f --rakefile"), set("-T --tasks -n --dry-run -P -D --help -W"));

const swift = subcommands({ test: "test", build: "build" }, set("--filter --skip --specifier --disable-xctest --disable-swift-testing"), set("--show-bin-path --show-codecov-path --show-code-coverage-path --show-coverage-path -l"));

const bazelCommand = subcommands({ test: "test", build: "build" }, set("--test_filter --nobuild --noanalyze --run_under"), set(""), undefined, [2, 4, 8]);
const BAZEL_FLAGS = set(
  `--batch --nobatch --home_rc --nohome_rc --system_rc --nosystem_rc --workspace_rc --noworkspace_rc
   --ignore_all_rc_files --block_for_lock --noblock_for_lock --client_debug --quiet`,
);
const BAZEL_VALUES = set(
  `--bazelrc --output_base --output_user_root --max_idle_secs --host_jvm_args --server_javabase
   --install_base --io_nice_level --local_startup_timeout_secs --connect_timeout_secs
   --digest_function --invocation_policy --failure_detail_out`,
);
/** An option in front of the command that is not known could take the command for its value. */
const bazel: Handler = (all) => {
  const args = new Args(all);
  return args.options(BAZEL_FLAGS, BAZEL_VALUES) ? bazelStep(args.rest()) : OTHER;
};
const bazelStep: Handler = (all) =>
  weaken(bazelCommand(all), /(?:^| )--(?:test_arg[= ]\S*(?:filter|list)|build=(?:false|no|0)(?: |$))/.test(textOf(all)));

const tox = environments(/^-[vqr]*[em](.*)$/, set("--listenvs --listenvs-all --devenv --showconfig --pkg-only --sdistonly -n -b"), set("--skip-missing-interpreters"), /^-[vq]*[al]/, { verbs: set("run r run-parallel p") });

const nox = environments(/^(?:-[rRvxN]*[set]|--sessions?|--tags?)(.*)$/, set("--list-sessions --install-only -k --keywords --usage"), set("--no-error-on-missing-interpreters -p --python --pythons --extra-pythons --force-python"), /^-l/, { several: true });

const HANDLERS: Readonly<Record<string, Handler>> = {
  npm,
  pnpm,
  yarn,
  bun,
  node,
  tsx: node,
  deno,
  make,
  gmake: make,
  just: recipe(set("-f --justfile -d --working-directory"), set("-l --list -n --dry-run --show --summary --help --version --evaluate -s --dump --choose --variables --groups"), { takesWords: true }),
  task: recipe(set("-d --dir -t --taskfile"), set("-l --list -a --list-all -n --dry -w --watch --help --version --summary --init --status")),
  rake: (all) => rake(all.map((word) => (word.text === "spec" ? { ...word, text: "test" } : word))),
  composer: recipe(set("-d --working-dir"), set("--help --version -V -l --list --no-scripts"), { verbs: set("run run-script") }),
  turbo,
  nx,
  lerna: (all) =>
    all[0]?.text === "run" ? scriptStep(all[1], all.slice(2), has(all, set("--scope --since --ignore"))) : OTHER,
  go,
  cargo,
  mvn: maven,
  mvnw: maven,
  gradle,
  gradlew: gradle,
  dotnet,
  swift: (all) => (all.some(({ text }) => text === "list" || text === "last") ? OTHER : weaken(swift(all), hasExactly(all, set("-s")))),
  // `-t` is the entry file of a build and a tag of a test.
  flutter: (all) => flutter(all[0]?.text === "build" ? all.filter(({ text }) => text !== "-t") : all),
  dart: subcommands({ test: "test", analyze: "lint" }, set("-n --name -N --plain-name -t --tags -x --exclude-tags"), set(""), undefined, [79]),
  mix: subcommands({ test: "test", compile: "build", credo: "lint" }, set("--only --stale --failed --mute-exit-status --exit-status"), set(""), /^(?:gen|categories|explain|info|help|version|diff)\b/),
  zig: (all) => {
    // `zig build <step>`: `test` runs the tests, `run` the program.
    const step = all[0]?.text === "build" ? operands(all.slice(1), set("-p --prefix --summary -j --seed"))[0] : undefined;
    if (step === undefined || step.text === "install") return zig(all);
    return step.text === "test" ? zig([step, ...all.slice(1).filter((word) => word !== step)]) : OTHER;
  },
  bazel,
  bazelisk: bazel,
  meson: subcommands({ test: "test", compile: "build" }, set("--suite --no-suite"), set("--clean --benchmark --gdb")),
  hatch: subcommands({ test: "test", build: "build" }, set(""), set("--show -s --clean-only --hooks-only")),
  uv: subcommands({ build: "build" }),
  poetry: subcommands({ build: "build" }),
  ruff,
  tox: (all) => weaken(tox(all), /(?:^| )(?:-x|--override)[= ]?\S*(?:ignore_outcome|commands)/.test(textOf(all))),
  // It leaves out a session whose Python is not there.
  nox: (all) => weaken(nox(all), all.some(({ text }) => /^[^-].*-(?:py|pypy)?\d+(?:\.\d+)?$/.test(text))),
  coverage,
  php,
  artisan,
  ninja,
  cmake,
  xcodebuild,
  rails,
  "manage.py": manage,
};

/** Steps over the runner's own options and reads the command behind them. */
function run(args: Args, runner: Runner): Step {
  if (beforeDashes(args.rest()).some(({ text }) => runner.refuses?.test(text) === true)) return OTHER;
  if (!args.options(runner.flags ?? set(""), runner.values ?? set(""), runner.prefix)) return OTHER;
  for (let count = runner.operands ?? 0; count > 0; count -= 1) args.next();
  if (runner.assignments) {
    while (/^[A-Za-z_]\w*=/.test(args.peek()?.text ?? "")) args.next();
  }
  if (runner.builtins !== true && BUILTINS.has(args.peek()?.text ?? "")) return OTHER;
  const step = stepOf(args.rest());
  if (runner.readies !== true) return step;
  if (step.type === "shell") return { ...step, mayMiss: true };
  return step.type === "check" ? { ...step, otherWork: true } : OTHER;
}
/** `nix develop .#ci -c npm test`: all behind `-c` is the command. */
function nixDevelop(all: readonly Word[]): Step {
  const end = all.findIndex(({ text }) => text === "-c" || text === "--command");
  const names: string[] = [];
  for (let index = 0; index < end; index += 1) {
    const { text } = all[index]!;
    if (NIX_VALUES.has(text)) index += 1;
    else if (NIX_PAIRS.has(text)) index += 2;
    else if (!text.startsWith("-")) names.push(text);
    else if (!NIX_FLAGS.has(text)) return OTHER;
  }
  return names[0] === "develop" ? run(new Args(all.slice(end + 1)), { readies: true }) : OTHER;
}
/** `mise exec node@22 -- npm test`: the command stands behind the dashes only. */
function miseExec(all: readonly Word[]): Step {
  const dashes = all.findIndex(({ text }) => text === "--");
  const own = new Args(all.slice(0, Math.max(dashes, 0)));
  while (own.peek() !== undefined) {
    if (!own.options(MISE_FLAGS, MISE_VALUES)) return OTHER;
    own.next();
  }
  return dashes === -1 ? OTHER : run(new Args(all.slice(dashes + 1)), {});
}
const BUILTINS = set("cd pushd popd source . set shopt setopt unsetopt emulate export unset exit return exec eval trap builtin");

function shell(all: readonly Word[], plain: boolean): Step {
  let errexit = false;
  let pipefail = false;
  for (let index = 0; index < all.length; index += 1) {
    const { text } = all[index]!;
    const off = text.startsWith("+");
    if (!/^[-+][a-zA-Z]+$/.test(text)) break;
    if (text.includes("n")) return OTHER;
    if (text.includes("e")) errexit = !off;
    if (text.includes("o")) {
      const name = all[(index += 1)]?.text;
      if (name === "pipefail") pipefail = !off;
      if (name === "errexit") errexit = !off;
    }
    if (text.includes("c") && !off) {
      const line = all[index + 1];
      // Another `sh` than bash reads these in its own way, or not at all.
      if (plain && /&>|>&(?![ \t]*[\d-])|<<<|\|&|[<>]\(|\bpipefail\b/.test(line?.text ?? "")) {
        return { type: "unreadable" };
      }
      return line?.literal
        ? { type: "shell", line: line.text, errexit, pipefail, replaces: false }
        : OTHER;
    }
  }
  return OTHER;
}

function setBuiltin(all: readonly Word[]): Step {
  const step: { type: "set"; errexit?: boolean; pipefail?: boolean } = { type: "set" };
  // With `-n` the shell only reads what follows.
  if (/(?:^| )(?:-[a-zA-Z]*n|-[a-zA-Z]*o noexec)/.test(textOf(all))) {
    return { type: "unreadable" };
  }
  for (let index = 0; index < all.length; index += 1) {
    const { text } = all[index]!;
    if (text === "--" || !/^[-+][a-zA-Z]+$/.test(text)) break;
    const on = text.startsWith("-");
    if (text.includes("e")) step.errexit = on;
    if (text.includes("o")) {
      const name = all[(index += 1)]?.text;
      if (name === "pipefail") step.pipefail = on;
      if (name === "errexit") step.errexit = on;
    }
  }
  return step;
}

function trap(action: Word | undefined): Step {
  const known = action === undefined || action.literal;
  return known && !/\b(?:exit|return|exec|eval)\b/.test(action?.text ?? "") ? OTHER : { type: "unreadable" };
}

function exitStep(code: Word | undefined): Step {
  if (code === undefined || code.parameter === "?") return { type: "exit", code: "last" };
  if (code.literal && /^\d+$/.test(code.text)) return { type: "exit", code: Number(code.text) % 256 === 0 };
  return { type: "exit", code: { variable: code.parameter ?? "" } };
}

/** The name a path or a package argument starts: `./node_modules/.bin/jest`, `vitest@3`. */
function programName(text: string): string {
  const name = text.slice(text.lastIndexOf("/") + 1);
  if (name === "manage.py" || name === "py.test") return name;
  return name.replace(/(?<=.)@[\w.^~-]+$/, "").replace(/\.(?:js|cjs|mjs|cmd|exe|bat)$/, "");
}

const MAX_PREFIXES = 20;
let prefixes = 0;
/** A program behind others (`env timeout 5 npx jest`), as far as anyone would write it. */
function behind(read: () => Step): Step {
  if (prefixes >= MAX_PREFIXES) return { type: "unreadable" };
  prefixes += 1;
  try {
    return read();
  } finally {
    prefixes -= 1;
  }
}

const programStep = (path: string, args: readonly Word[]): Step =>
  behind(() => programOf(path, args));

function programOf(path: string, args: readonly Word[]): Step {
  const name = programName(path);
  if (/^(?:python|pypy)[\d.]*$|^py$/.test(name)) return python(args);
  if (/^(?:ba|z|da|k)?sh$/.test(name)) return shell(args, /^(?:da)?sh$/.test(name));
  if (Object.hasOwn(RUNNERS, name)) return run(new Args(args), RUNNERS[name]!);
  if (name === "gtimeout") return run(new Args(args), RUNNERS.timeout!);
  if (Object.hasOwn(ENVIRONMENTS, name)) {
    const inside = new Args(args);
    if (
      inside.options(RUN_OPTIONS.flags, RUN_OPTIONS.values) &&
      inside.peek()?.text === ENVIRONMENTS[name]
    ) {
      inside.next();
      // `uv run -m pytest`
      if (inside.peek()?.text === "-m") return python(inside.rest());
      return run(inside, RUN_OPTIONS);
    }
  }
  const starter = Object.hasOwn(STARTERS, name) ? STARTERS[name]! : {};
  const verb = args[0]?.text ?? "";
  if (Object.hasOwn(starter, verb)) return run(new Args(args.slice(1)), starter[verb]!);
  if (name === "nix") return nixDevelop(args);
  if (name === "mise" && /^(?:exec|x)$/.test(verb)) return miseExec(args.slice(1));
  if (name === "uv" && verb === "tool" && args[1]?.text === "run") {
    return run(new Args(args.slice(2)), RUNNERS.uvx!);
  }
  if (name === "corepack" && /^(?:npm|npx|pnpm|yarn)(?:@|$)/.test(verb)) {
    return programStep(verb, args.slice(1));
  }
  const tool = toolStep(name, args);
  if (tool !== null) return tool;
  return Object.hasOwn(HANDLERS, name) ? HANDLERS[name]!(args) : OTHER;
}

/** What one simple command does, with its assignments already taken off. */
export function stepOf(command: readonly Word[]): Step {
  const [program, ...args] = command;
  if (program === undefined) return { type: "ok" };
  if (!program.literal) return OTHER;
  switch (program.text) {
    case "false":
      return { type: "fails" };
    case "exit":
      return exitStep(args[0]);
    case "set":
      return setBuiltin(args);
    case "exec": {
      if (args.length === 0) return { type: "ok" };
      const step = behind(() => stepOf(args));
      return "replaces" in step || step.type === "other" || step.type === "filter"
        ? { ...step, replaces: true }
        : { type: "other", replaces: true };
    }
    case "mkdir":
      return has(args, set("-p")) ? { type: "ok", mayMiss: true } : OTHER;
    case "rm":
      return args.some(({ text }) => /^-[a-zA-Z]*f/.test(text)) ? { type: "ok", mayMiss: true } : OTHER;
    case "return":
    case "builtin":
    case "eval":
      return { type: "unreadable" };
    case "trap":
      return trap(args[0]?.text === "--" ? args[1] : args[0]);
    case "shopt":
      // It can also turn the options of `set` on and off.
      return args.some(({ text }) => /^-[a-z]*o/.test(text)) ? { type: "unreadable" } : OTHER;
    case "emulate":
      return { type: "unreadable" };
    case "setopt":
    case "unsetopt":
      // zsh reads the names in any case and with underscores, as `NO_ERR_EXIT`.
      return args.some(
        ({ text, literal }) =>
          !literal || /^[-+]|errexit|errreturn|pipefail|exec$/i.test(text.replaceAll("_", "")),
      )
        ? { type: "unreadable" }
        : OTHER;
    case "tee":
      // The folder can be missing: then `tee` fails and the check did not.
      return { type: "filter", mayFail: args.some(folderMayBeMissing) };
    case "cat":
    case "tail":
      return { type: "filter" };
    default:
      if (MAY_MISS.has(program.text)) return { type: "ok", mayMiss: true };
      return HARMLESS.has(program.text) ? { type: "ok" } : programStep(program.text, args);
  }
}

/** Whether a command can give a variable another value than the line shows. */
export function setsVariables([program, ...args]: readonly Word[]): boolean {
  if (program?.text === "printf") return has(args, set("-v"));
  return /^(?:export|declare|typeset|local|readonly|read|unset|let|mapfile|readarray|getopts|\.|source|command|env)$/.test(program?.text ?? "");
}

/** Whether a word sets a variable that can make npm, `make` or `pytest` do something else. */
export function changesTool(word: string): boolean {
  const [, setting] = /^npm_config_(\w+)=/i.exec(word) ?? [];
  if (setting !== undefined) {
    return !/^(?:loglevel|cache|registry|audit|fund|progress|color|yes|update_notifier|offline|prefer_offline)$/i.test(setting);
  }
  const [, name, value] = /^([A-Z_]+)=(.*)$/s.exec(word) ?? [];
  if (name === undefined || !Object.hasOwn(HARMLESS_SETTINGS, name)) return false;
  return !words(value!).every((option) => option === "" || HARMLESS_SETTINGS[name]!.test(option));
}

const MAKE_SETTINGS = /^(?:-?[sk]|-?j\d*|\d+)$/;
const OFF = /^(?:0|false)$/;
const JAVA_SETTINGS = /^(?!-D.*(?:skip|test|fail|groups))/i;
const RUBY_SETTINGS = /^(?:--colou?r|--format|-f|\w+)$/;
/** Variables that hold options of a tool, with the options that leave its check as it is. */
const HARMLESS_SETTINGS: Readonly<Record<string, RegExp>> = {
  MAKEFLAGS: MAKE_SETTINGS,
  GNUMAKEFLAGS: MAKE_SETTINGS,
  PYTEST_ADDOPTS: /^(?:-[vqsx]+|-n|auto|\d+|--color=\w+|--tb=\w+)$/,
  GOFLAGS: /^--?(?:(?:mod|tags|timeout|buildvcs|p|ldflags)=.*|count=[1-9]\d*|race|v|trimpath)$/,
  MAVEN_ARGS: /^(?:-[BqeTUo]|-ntp|--batch-mode|--no-transfer-progress|\d+C?)$/,
  SPEC_OPTS: RUBY_SETTINGS,
  RUBOCOP_OPTS: RUBY_SETTINGS,
  NODE_OPTIONS: /^(?!--?(?:test|check|c$|v$|version|h$|help|watch|eval|e$|p$|print))/,
  TASK_DRY: OFF,
  JUST_DRY_RUN: OFF,
  NX_DRY_RUN: OFF,
  TOX_NO_TEST: OFF,
  TOX_OVERRIDE: /^$/,
  INSTA_FORCE_PASS: OFF,
  NEXTEST_NO_TESTS: /^fail$/,
  TESTINGPLATFORM_EXITCODE_IGNORE: /^$/,
  MOCHA_OPTIONS: /^(?!-)|^--(?:timeout|reporter|colou?r|exit|bail|recursive|require)\b/,
  MAVEN_OPTS: JAVA_SETTINGS,
  JAVA_TOOL_OPTIONS: JAVA_SETTINGS,
  JDK_JAVA_OPTIONS: JAVA_SETTINGS,
  TOXENV: /^(?:py(?:py)?\d*,?)+$/,
  TOX_SKIP_ENV: /^$/,
  NOXSESSION: /^tests?$/,
  GTEST_FILTER: /^\*$/,
};

/** Whether one of `words` in front of the paths is `long`, or has the letter that `short` looks for. */
function hasFlag(words: readonly Word[], long: string, short: RegExp): boolean {
  const end = words.findIndex(({ text }) => text === "--");
  return (end === -1 ? words : words.slice(0, end)).some(({ text }) => text === long || short.test(text));
}

/** The work a `git` command throws away. */
export function undoOf(command: readonly Word[]): UndoKind | undefined {
  const [program, ...all] = command;
  if (program === undefined || !program.literal) return undefined;
  if (/^(?:sudo|command|env|time)$/.test(program.text)) {
    const at = all.findIndex(({ text }) => /(?:^|\/)git$/.test(text));
    return at === -1 || all.slice(0, at).some(({ text }) => !/^-|=/.test(text))
      ? undefined
      : undoOf(all.slice(at));
  }
  if (!/(?:^|\/)git$/.test(program.text)) return undefined;
  const args = new Args(all);
  if (!args.options(set("--no-pager -P --no-optional-locks"), set("-C -c --git-dir --work-tree"))) {
    return undefined;
  }
  const verb = args.next()?.text;
  const rest = args.rest();
  if (has(rest, set("--help -h"))) return undefined;
  switch (verb) {
    case "reset":
      return has(rest, set("--hard")) ? "reset-hard" : undefined;
    case "revert":
      return has(rest, set("--abort --quit --continue --skip")) ? undefined : "revert";
    case "clean":
      // Without -f git deletes nothing, unless it was configured so or a person says yes.
      return hasFlag(rest, "--force", /^-[^e-]*f/) && !hasFlag(rest, "--dry-run", /^-[^e-]*n/)
        ? "clean"
        : undefined;
    case "restore":
      // On the index alone it unstages: the files on the disk stay as they are.
      return hasFlag(rest, "--staged", /^-[^s-]*S/) && !hasFlag(rest, "--worktree", /^-[^s-]*W/)
        ? undefined
        : "restore";
    case "checkout":
      return rest[0]?.text === "--" || rest[0]?.text === "." ? "restore" : undefined;
    default:
      return undefined;
  }
}
