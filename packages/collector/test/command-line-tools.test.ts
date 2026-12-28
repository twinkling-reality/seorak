/**
 * Every tool, runner and option that `command-line/programs.ts` knows, one line each, and
 * the shell syntax `command-line/parse.ts` reads. `check-result.test.ts` has the rule itself.
 */
import { describe, expect, it } from "vitest";
import { checkResult, undoKindOf, type LineEnd } from "../src/command-line/check-result.ts";

const read = (line: string, end: LineEnd): string => {
  const result = checkResult(line, end);
  if (result?.kind === undefined) return "none";
  return `${result.kind}${result.passed === undefined ? "?" : result.passed ? "+" : "-"}`;
};
const ends = (line: string): string => `${read(line, 0)} ${read(line, "failed")}`;
const lines = (text: string): string[] => text.trim().split(/\s*\n\s*/);

const DECISIVE = {
  test: `
    vitest run
    jest
    pytest
    py.test
    mocha
    ava
    jasmine
    rspec
    phpunit
    pest
    bats test
    playwright test
    cypress run
    tsx --test a.test.ts
    node --run test
    npm tst
    npm run-script test
    npm exec vitest run
    npm x -- vitest run
    pnpm test
    pnpm t
    pnpm run test
    pnpm exec vitest run
    pnpm dlx vitest run
    pnpm e2e
    yarn test
    yarn run test
    yarn exec vitest run
    yarn dlx vitest run
    yarn --cwd a test
    bun run test
    bun x vitest run
    bun vitest run
    bunx vitest run
    deno test
    deno task test
    cross-env CI=1 jest
    time -p jest
    nice -n 5 jest
    nice -10 jest
    nohup jest
    command jest
    stdbuf -oL jest
    stdbuf -o L jest
    xvfb-run -a jest
    caffeinate -i jest
    dotenv -e .env -- jest
    env -u A B=1 jest
    sudo -u me jest
    timeout -k 5 60 jest
    gtimeout 60 jest
    uvx --with a pytest
    c8 -r text jest
    nyc --all jest
    uv run -m pytest
    poetry run pytest
    pipenv run pytest
    pdm run pytest
    rye run pytest
    hatch run pytest
    pipx run pytest
    python -W error -m pytest
    python -m coverage run -m pytest
    coverage run -m pytest
    nox
    nox -s tests
    tox
    tox run-parallel
    make tests
    gmake test
    just test
    task test
    rake test
    composer test
    composer run-script test
    lerna run test
    nx test web
    turbo test
    cargo nextest run
    cargo t
    dotnet test
    swift test
    flutter test
    dart test
    mix test
    zig test a.zig
    bazel test //...
    bazelisk test //...
    meson test
    hatch test
    php artisan test
    php vendor/bin/phpunit
    python3 app/manage.py test
    rails test:system
    ninja test
    xcodebuild -scheme A test
    gradle check
    gradle --rerun test
    gradle --no-watch-fs test`,
  build: `
    webpack
    rollup -c
    tsup
    esbuild a.ts --bundle
    vite build
    next build
    nuxt build
    astro build
    bun run build
    bun build a.ts
    deno task build
    cargo build --release
    cargo b
    make all
    make -j 8
    make build
    dotnet build
    swift build
    flutter build ios
    mix compile
    zig build
    bazel build //...
    bazelisk build //...
    meson compile
    hatch build
    uv build
    poetry build
    python -m build
    ninja
    cmake --build build
    xcodebuild build
    gradle assembleDebug
    mvn compile
    npm run compile`,
  typecheck: `
    tsc
    vue-tsc --noEmit
    tsgo
    svelte-check
    mypy .
    pyright
    basedpyright
    tsd
    phpstan analyse src
    psalm
    ty check
    deno check a.ts
    cargo check
    cargo c
    npm run type-check
    npm run check-types
    npm run check:types
    npm run types:check
    npm run check:type`,
  lint: `
    eslint .
    oxlint
    stylelint a.css
    xo
    standard
    flake8
    pylint a
    rubocop
    standardrb
    staticcheck ./...
    swiftlint
    golangci-lint run
    biome check .
    biome ci
    isort --check-only .
    black --check .
    prettier -l .
    ruff check
    deno lint
    deno fmt --check
    flutter analyze
    dart analyze
    mix credo
    gradle ktlintCheck
    npm run format:check
    npm run check:format
    npm run fmt:check
    npm run format-check
    npm run check-format
    npm run prettier:check`,
};

/** It ran, but it ends with 0 as well when it found nothing to do. */
const MAY_CHECK_NOTHING = {
  test: `
    jest --findRelatedTests a.ts
    jest --onlyChanged
    jest --changedSince=main
    jest --onlyFailures
    jest -t name
    jest --testNamePattern=name
    jest --test-name-pattern=name
    vitest related a.ts
    vitest run --changed
    vitest run --pass-with-no-tests
    playwright test --grep name
    playwright test --last-failed
    playwright test --only-changed
    mocha --grep name
    ava --match name
    rspec --example name
    phpunit --filter name
    pest --dirty
    bats --filter name a
    ctest -L unit
    pytest --suppress-no-test-exit-code
    python -m unittest -k name
    node --test --test-name-pattern=name a.test.js
    npm test --if-present
    npm test -- -t name
    pnpm -r test
    pnpm --filter=web exec vitest run
    yarn workspaces foreach -A run test
    bun --filter web test
    deno test --filter name
    lerna run test --since main
    nx affected -t test
    nx run-many --targets=test
    turbo run test --affected
    dotnet test --filter name
    swift test --filter name
    flutter test --name name
    dart test -n name
    mix test --only name
    cargo test -- --ignored
    cargo nextest run --no-tests=pass
    go test -skip name ./...
    php artisan test --filter name
    python manage.py test --tag name
    rails test -n name
    mvn test -Dsurefire.failIfNoSpecifiedTests=false
    mvn test -fn
    make -i test`,
  build: `mvn package -DskipTests --fail-never`,
  lint: `
    eslint --no-error-on-unmatched-pattern a
    stylelint --allow-empty-input a
    golangci-lint run --issues-exit-code=0
    npm run lint:affected`,
};

const NO_CHECK = `
    jest --help
    jest -h
    jest --version
    jest -v
    jest --watch
    jest --watchAll
    jest --init
    jest --showConfig
    jest --clearCache
    jest --clear-cache
    tox -n
    tox -e py -n
    vitest --ui
    vitest dev
    vitest watch
    vitest bench
    vitest init
    vitest -w
    vitest --standalone
    playwright test --list
    playwright test --debug
    playwright show-report
    cypress open
    mocha --dry-run
    mocha -w
    mocha --list-files
    ava reset-cache
    jasmine init
    rspec --dry-run
    rspec --bisect
    phpunit --list-tests
    phpunit --list-suites
    pest init
    bats -c a
    ctest -N
    ctest --show-only
    pytest --co
    pytest --fixtures
    pytest --markers
    pytest --setup-plan
    tsc --init
    tsc --showConfig
    tsc -w
    tsc --listFilesOnly
    tsc --noCheck
    tsc --all
    pyright --watch
    pyright --createstub a
    basedpyright --writebaseline
    phpstan clear-result-cache
    phpstan analyse --generate-baseline
    psalm --set-baseline=a
    ty server
    eslint --print-config a.js
    eslint --env-info
    oxlint --rules
    stylelint --print-config a.css
    pylint --list-msgs
    rubocop --auto-gen-config
    rubocop -L
    shellcheck --list-optional
    swiftlint rules
    golangci-lint linters
    biome format .
    isort .
    black .
    prettier .
    webpack serve
    webpack --watch
    rollup -w
    tsup --watch
    esbuild --servedir=a
    vite preview
    next dev
    nuxt dev
    astro dev
    npm run
    npm run dev
    npm run types
    npm run test:ui
    npm run build:watch
    npm run lint -- --help
    npm test -- -w
    pnpm install
    yarn add jest
    yarn workspaces list
    bun install
    deno test --no-run
    deno fmt
    deno run a.ts
    make -q test
    make help
    just --list test
    task --dry test
    rake -T test
    composer install
    turbo run test --dry-run
    turbo run test --graph
    nx run web:test --graph
    lerna bootstrap
    go test -c
    go test -list .
    go test -n ./...
    go run ./test
    cargo run
    cargo test --help
    cargo nextest list
    mvn --version
    mvn clean
    gradle test --dry-run
    gradle --continuous test
    gradle check -x test
    dotnet test --list-tests
    dotnet run
    swift build --show-bin-path
    nox -l
    tox --notest
    tox -l
    tox devenv
    coverage report
    python -m http.server
    python -c test
    python test.py
    php -S localhost:8000
    ninja -t clean
    ninja -n
    cmake -B build
    cmake --build build --target=install
    cmake --build build --target clean
    xcodebuild -list
    rails server
    bash -n test.sh
    timeout 5
    npx
    env`;

describe("a tool whose code tells both ends", () => {
  for (const [kind, text] of Object.entries(DECISIVE)) {
    it.each(lines(text))(`${kind}: %s`, (line) => expect(ends(line)).toBe(`${kind}+ ${kind}-`));
  }
});

describe("a tool that may have checked nothing", () => {
  for (const [kind, text] of Object.entries(MAY_CHECK_NOTHING)) {
    it.each(lines(text))(`${kind}: %s`, (line) => expect(ends(line)).toBe(`${kind}? ${kind}-`));
  }
});

describe("a tool that is asked for something else", () => {
  it.each(lines(NO_CHECK))("%s", (line) => expect(ends(line)).toBe("none none"));
});

/** `<command>: <options>`: with any one of them the command says nothing about its check. */
const ASKED_FOR_ELSE = `
  jest: --help -h --version -v --watch --watchAll --ui --list --listTests --list-tests --collect-only --co --dry-run --dry --init --showConfig --show-config --print-config --clearCache --notest
  tsc: -v -V --all --listFilesOnly --noCheck -w -d --clean --generateTrace
  vitest: watch dev list bench init complete -v -w --standalone --mergeReports
  pytest: -V --fixtures --fixtures-per-test --funcargs --markers --setup-plan --setup-only --cache-show
  mocha: -V -w --list-files --list-reporters --list-interfaces --pass-on-failing-test-suite
  ava: reset-cache debug -w
  jasmine: init examples version enumerate -v
  rspec: -v --bisect
  phpunit: --list-groups --list-suites --list-tests-xml --generate-configuration --migrate-configuration
  bats: -c --count -v
  ctest: -N --show-only --print-labels --build-and-test
  mypy: -V
  pyright: -w --createstub --verifytypes
  basedpyright: -w --createstub --writebaseline
  phpstan analyze: -b --generate-baseline
  psalm: --set-baseline --clear-cache --alter -v
  eslint: -v --env-info --inspect-config --exit-zero
  oxlint: --rules -V
  stylelint: -v
  standard: -v
  pylint: --list-msgs --generate-rcfile --generate-toml-config
  rubocop: -v -V -L --list-target-files --auto-gen-config --regenerate-todo --show-cops
  standardrb: -v
  shellcheck: -V --list-optional
  staticcheck: -version -explain -list-checks -merge
  swiftlint: version rules docs generate-docs baseline reporters
  biome lint: -V
  prettier --check: --write -w -v --find-config-path --file-info --support-info
  webpack: serve s server watch w init info i version configtest c -w -v
  rollup: -w -v
  tsup: -w -v
  esbuild: --serve --servedir
  vite build: -w
  npm test --: -w -l -v -V
  make test: -n -q -t -p -v --just-print --recon --question --touch --print-data-base --dry-run --unknown
  just: -l --list -n --dry-run --show --summary --help --version --evaluate
  task: -l --list -a --list-all -n --dry -w --watch --help --version --summary --init
  rake: -T --tasks -n --dry-run -P -D --help -W
  composer: --help --version -V -l --list
  nx test web: --help --version --graph --watch --dry-run
  go test: -n -h -help --help -c -list --list
  cargo test: --help -h --list --no-run --version
  mvn test: -h --help -v --version
  gradle test: -m --dry-run -h -? --help -v --version -t --continuous
  dotnet test: -t
  swift build: --show-bin-path
  ruff check: --help -h --version -V --watch -w --add-noqa --show-files --show-settings -e --diff --fix-only
  tox: -l --listenvs -a --listenvs-all --devenv
  nox: -l --list-sessions
  ninja: -t -n -h --help --version
  xcodebuild test: -list -showBuildSettings -showsdks -version -help -showdestinations`;

/** The same, where a check still runs but ends with 0 when these left nothing for it. */
const LEAVES_NOTHING = `
  jest: --passWithNoTests --pass-with-no-tests --onlyChanged --changed --changedSince --lastCommit --findRelatedTests --onlyFailures --only-failures --only-changed --last-failed --affected --since --staged --testNamePattern -t --grep -g --fgrep --filter -o -f
  eslint: --allow-empty-input --no-error-on-unmatched-pattern --no-errors-on-unmatched --pass-on-no-patterns --suppress-all --suppress-rule
  npm test --: --if-present -t -o -f
  mocha: -f
  ava: -m --match
  rspec: -e --example --example-matches --tag --failure-exit-code -n --next-failure
  phpunit: --group --testsuite --exclude-group
  pest: --group --testsuite --dirty
  bats: -f --filter --filter-tags --filter-status
  ctest --no-tests=error: -R -L -E -I -LE --tests-regex --label-regex --rerun-failed
  golangci-lint run: --issues-exit-code
  pnpm test: --filter -F --filter-prod -r --recursive --no-bail --parallel
  bun test: --filter -F
  deno test: --permit-no-files
  deno lint: --permit-no-files
  turbo test: --filter -F --affected --since
  lerna run test: --scope --since --ignore
  go test: -run --run -skip
  cargo test --: --ignored --skip name
  dotnet test: --filter
  swift test: --filter --skip
  flutter test: --name --plain-name -t --tags
  dart test: -n --name -N --plain-name -t --tags
  mix test: --only --stale --failed
  zig test a.zig: --test-filter
  bazel test: --test_filter --nobuild
  php artisan test: --filter --group
  artisan test: --filter --group
  python -m unittest: -k
  python manage.py test: -k --tag --exclude-tag
  rails test: -n --name
  node --test-name-pattern x --test a.js: 
  node --test-only --test a.js: 
  node --test-skip-pattern=x --test a.js: `;

const withOptions = (text: string): string[] =>
  lines(text).flatMap((row) => {
    const at = row.lastIndexOf(":");
    const options = row.slice(at + 1).trim();
    return options === "" ? [row.slice(0, at)] : options.split(" ").map((o) => `${row.slice(0, at)} ${o}`);
  });

describe("an option that asks for something else", () => {
  it.each(withOptions(ASKED_FOR_ELSE))("%s", (line) => {
    const named = /^(?:just|task|rake|composer) /.test(line) ? `${line} test` : line;
    expect(ends(named)).toBe("none none");
    expect(read(`${named} && npm test`, "failed")).toBe("none");
  });

  it.each(
    `watch ui dev debug serve server open init setup install clean update report list generate
     record up down start stop reset seed migrate prepare db env docker deploy publish release
     format validate snapshot snapshots image push deps gen clear`.split(/\s+/),
  )("npm run test:%s", (part) => expect(ends(`npm run test:${part}`)).toBe("none none"));
});

describe("a later part of a script name in camel case", () => {
  it.each([
    ["npm run test:clearCache", "none none"],
    ["yarn test:updateSnapshot", "none none"],
    ["npm run lint:clearCache", "none none"],
    ["npm run build:clearCache", "none none"],
    ["npm run test:onlyChanged", "test? test-"],
    ["npm run test:e2eLocal", "test+ test-"],
    ["npm run test:typeCheck", "typecheck+ typecheck-"],
    ["npm run typeCheck", "typecheck+ typecheck-"],
    ["npm run build:webServer", "build+ build-"],
    ["npm run TEST", "test+ test-"],
    ["npm run test:CI", "test+ test-"],
  ])("%s", (line, expected) => expect(ends(line)).toBe(expected));
});

describe("an option that may leave nothing to check", () => {
  it.each(withOptions(LEAVES_NOTHING))("%s", (line) => expect(ends(line)).toMatch(/^(\w+)\? \1-$/));

  it.each(["staged", "affected", "changed", "related"])("npm run test:%s", (part) =>
    expect(ends(`npm run test:${part}`)).toBe("test? test-"),
  );
});

describe("a pass that no check earned", () => {
  it.each(
    lines(`
      npm exec prettier --check .
      npm x prettier --list-different .
      npm exec vitest run --version
      npm exec -p a tsc -c b
      cd web 2>/dev/null || exit 0; npm test
      cd web || { echo skip; exit 0; }; npm test
      cd web || exit 0; npm test | tail -20
      . venv/bin/activate || exit 0; pytest
      ./gradlew installDebugAndroidTest
      gradle dependencies --configuration compileClasspath
      gradle tasks --group build
      gradle help --task test
      gradle run --args test
      tox -av
      tox -lv
      tox --showconfig
      nox -s tests --install-only
      mypy --install-types --non-interactive
      pytest --collectonly
      tsc -showConfig
      tsc -version
      tsc -help
      tsc --showconfig
      vue-tsc --nocheck
      just -s test
      task test --status
      swift test list
      swift test --show-codecov-path
      cargo clippy --explain X
      cargo clippy -V
      pylint --help-msg=C0114
      pylint --list-msgs-enabled
      pylint --list-groups
      rubocop --stop-server
      cmake --build b -- clean
      cmake --build b -- -n
      ninja -nv
      meson compile --clean
      rails test:prepare
      zig build -l
      zig build --list-steps
      mix credo gen.config
      xcodebuild test -enumerate-tests
      npm run test:e2e:codegen
      npm run test:cleanup
      npm run test:fixtures
      npm run test:logs
      make test-teardown
      make lint-tools
      npm run types:supabase
      npm run test:help
      npm run build:info
      npx webpack help
      npx playwright test --ui-port=0
      npx vitest --reporter verbose list
      npx vitest run --merge-reports
      npx turbo ls test
      npx turbo prune test
      npx turbo query test
      npx turbo boundaries build
      tox --pkg-only
      hatch test --show
      hatch build --clean-only
      go test ./... -count=0
      python -h -m pytest
      make test MAKEFLAGS=-n
      rubocop --show-docs-url Style/Foo
      phpunit --warm-coverage-cache
      flake8 --bug-report
      dotnet build --getProperty:TargetFramework
      xcodebuild -scheme App -showTestPlans test
      mkdir -p x || exit 0; npm test
    `),
  )("%s", (line) => expect(read(line, 0)).toBe("none"));

  it.each([
    ["npm exec -- prettier --check .", "lint+ lint-"],
    ["npm exec prettier -- --check .", "lint+ lint-"],
    ["npm exec tsc --noEmit", "typecheck+ typecheck-"],
    ["cd web || exit 1; npm test", "test+ test-"],
    ["cd web || true; npm test", "test+ test-"],
    ["cd web && npm test | tail -20", "test? none"],
    ["cd web && npm test", "test+ test-"],
    ["set -e; cd web && npm test; echo done", "test? test-"],
    [". venv/bin/activate && { pytest || exit 1; }; echo ok", "test? test-"],
    ["pnpm run --if-present build", "build? build-"],
    ["pnpm --if-present test", "test? test-"],
    ["./gradlew assembleAndroidTest", "build+ build-"],
    ["./gradlew :app:assembleDebugAndroidTest", "build+ build-"],
    ["./gradlew --no-daemon --stacktrace integrationTest", "test+ test-"],
    ["mypy --install-types --non-interactive src", "typecheck+ typecheck-"],
    ["tox -vv", "test+ test-"],
    ["tox -eall-lint", "none none"],
    ["cmake --build b -- -j 8", "build+ build-"],
    ["mvn verify -D skipTests", "build+ build-"],
    ["mvn verify --define skipTests", "build+ build-"],
    ["mvn integration-test", "test? test-"],
    ["jest --testFailureExitCode=0", "test? test-"],
    ["nox -t lint", "lint+ lint-"],
    ["tox -m lint", "lint+ lint-"],
    ["xcodebuild -scheme test build", "build+ build-"],
    ["xcodebuild -scheme App test", "test+ test-"],
    ["set -e\r\nnpm test\r\necho done\r\n", "none none"],
  ])("%j", (line, expected) => expect(ends(line)).toBe(expected));

  it("a destination that xcodebuild does not find is no failed test", () => {
    expect(read("xcodebuild test", 65)).toBe("test-");
    expect(read("xcodebuild test", 70)).toBe("none");
  });
});

describe("options that real tools were seen to end with 0 for, on a project whose check fails", () => {
  it.each([
    // It lists the tests or sessions, waits for a client, or prints what it would do.
    "npx jest --collectTests",
    "npm test -- --collectTests",
    "npx eslint --mcp src",
    "npm run lint -- --mcp",
    "npx tsgo --lsp -stdio",
    "npx tsgo --api",
    "npx oxlint --lsp",
    "cargo +nightly test -Z unstable-options --unit-graph",
    "nox -s",
    "nox -rs",
    "nox -e",
    "nox -s -- -x",
  ])("%s runs no check", (line) => expect(ends(line)).toBe("none none"));

  it.each([
    ["npx jest --changedFilesWithAncestor", "test"],
    ["npm test -- --changedFilesWithAncestor", "test"],
    ["npx vitest run --sinceLastRun x", "test"],
    ["npm test -- --sinceLastRun", "test"],
    // Without a call of `run()` no test starts.
    ["npx mocha --delay", "test"],
    // No rule is at work.
    ["npx eslint --no-config-lookup src", "lint"],
    ["npx eslint --no-eslintrc src", "lint"],
    ["npm run lint -- --no-eslintrc", "lint"],
    ["npx eslint --no-eslintrc --rulesdir rules src", "lint"],
    ["npx eslint --config-lookup=false src", "lint"],
    ["npx eslint --eslintrc=false src", "lint"],
    ["make lint ARGS=--no-config-lookup", "lint"],
    ["npx prettier --check --require-pragma src", "lint"],
    // They read their standard input, which can be empty.
    ["npx prettier --check --stdin-filepath src/a.js", "lint"],
    ["ruff check --stdin-filename x.py -", "lint"],
  ])("%s that ends with 0 proves nothing", (line, kind) =>
    expect(ends(line)).toBe(`${kind}? ${kind}-`),
  );

  it.each([
    ["npx eslint --no-config-lookup -c eslint.ci.js src", "lint"],
    ["npx eslint --no-eslintrc --config=.eslintrc.ci.json src", "lint"],
    ["npx eslint --no-config-lookup --rule 'no-var: error' src", "lint"],
    ["npm run lint -- --no-eslintrc -c .eslintrc.ci.json", "lint"],
    ["make lint ARGS='--no-config-lookup -c eslint.ci.js'", "lint"],
    ["npx eslint --no-config-lookup=false src", "lint"],
    ["npx prettier --check --check-ignore-pragma src", "lint"],
    ["npx jest --changedFilesWithAncestor=false", "test"],
    ["nox -s tests", "test"],
    ["nox -rs tests -- -x", "test"],
    ["nox", "test"],
  ])("%s is the whole check", (line, kind) => expect(ends(line)).toBe(`${kind}+ ${kind}-`));
});

describe("a code that says the tool could not do its work", () => {
  it.each<[string, number[], number]>([
    ["pytest", [4, 5], 1],
    ["python -m unittest", [5], 1],
    ["mypy .", [2], 1],
    ["pyright", [2, 3, 4], 1],
    ["basedpyright", [2, 3, 4], 1],
    ["ty check", [2, 101], 1],
    ["eslint .", [2], 1],
    ["stylelint a.css", [1, 64, 78], 2],
    ["pylint a", [32], 2],
    ["rubocop", [2], 1],
    ["shellcheck a.sh", [2, 3, 4], 1],
    ["golangci-lint run", [2, 3, 4, 5, 6, 7], 1],
    ["black --check .", [2, 123], 1],
    ["prettier --check .", [2], 1],
    ["ruff check .", [2], 1],
    ["cargo build", [1], 101],
    ["cargo check", [1], 101],
    ["cargo clippy", [1], 101],
  ])("%s", (line, others, finding) => {
    for (const code of others) expect(read(line, code), String(code)).toBe("none");
    expect(read(line, finding)).toMatch(/-$/);
  });

  it.each([125, 126, 127, 254])("%i: it never started", (code) => {
    expect(read("npm test", code)).toBe("none");
  });
});

describe("shell syntax", () => {
  it.each([
    ["npm run `echo test`", "none none"],
    ["echo `date` && npm test", "test+ test-"],
    ["npm run $'test'", "test+ test-"],
    ["echo $'it\\'s' && npm test", "test+ test-"],
    ["echo $((1 + (2 * 3))) && npm test", "test+ test-"],
    ["echo ${A:-b} && npm test", "test+ test-"],
    ["npm run ${A:-test}", "none none"],
    ["npm run {lint,test}", "none none"],
    ['echo "a \\" && b" && npm test', "test+ test-"],
    ['npm run "te\\\nst"', "test+ test-"],
    ["npm run te\\st", "test+ test-"],
    ["cat <<-A\n\tnpm run lint\n\tA\nnpm test", "test+ test-"],
    ["cat <<A\n\tA\nA\nnpm test", "test+ test-"],
    ["npm test\r\nnpm run lint\r\n", "test? lint-"],
    ["time -p npm test", "test+ test-"],
    ["npm test < a.txt", "test+ none"],
    ["npm test <<< a", "test+ test-"],
    ["npm test &> /dev/null", "test+ test-"],
    ["npm test >> a.log 2>&1", "test+ test-"],
    ["npm test |& tail", "test? none"],
    ["(npm test) > a/b.log", "test+ none"],
    ["! npm test", "test? none"],
    ["npm test;; ls", "none none"],
    ["((1)) && npm test", "none none"],
    ["false; npm test", "test+ test-"],
    ["false && npm test", "none none"],
    ["false || npm test", "test+ test-"],
    ["npm test | exit 0", "none none"],
    ["npm test; exit $CODE", "test? none"],
    ["npm test; status=$?; exit $status", "test? none"],
    ["code=$(a); npm test", "test+ test-"],
    ["code=$(a) && npm test", "test+ none"],
    ["mkdir -p a && npm test", "test+ test-"],
    ["mkdir a && npm test", "test+ none"],
    ["rm -rf a && npm test", "test+ test-"],
    ["rm a && npm test", "test+ none"],
    ["exec npm test", "test+ test-"],
    ["exec npm test; true", "test+ test-"],
    ["bash -c 'bash -c \"npm test\"'", "test+ test-"],
    ["make deps test", "test+ none"],
    ["a &\nwait\nnpm test", "test+ test-"],
    ["npm test &", "test? none"],
  ])("%j", (line, expected) => expect(ends(line)).toBe(expected));

  it.each(
    lines(`if then elif else fi for while until do done case esac select function coproc repeat
      foreach`).flatMap((row) => row.split(" ")),
  )("a line with the word %s is not read", (word) => {
    expect(ends(`${word} a; npm test`)).toBe("none none");
    expect(ends(`echo ${word}; npm test`)).toBe("test+ test-");
  });
});

describe("where an undo is found", () => {
  it.each([
    ["git clean -fd", "clean"],
    ["git restore a.ts", "restore"],
    ["git status | git reset --hard", "reset-hard"],
    ["npm test || git reset --hard", "reset-hard"],
    ["(cd a && git revert HEAD)", "revert"],
    ["sudo git clean -fd", "clean"],
    ["git reset HEAD~1", undefined],
    ["git clean --dry-run", undefined],
    ["git revert --quit", undefined],
  ])("%s", (line, kind) => expect(undoKindOf(line)).toBe(kind));
});
