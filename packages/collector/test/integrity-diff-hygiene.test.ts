import { execFileSync, spawnSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { SessionHygieneFacts } from "@seorak/types";
import { parseSessionEvent } from "@seorak/types/event-validation";
import { assertEmitSafe } from "../src/emit.ts";
import {
  deriveSessionIntegrityEvent,
  inspectGitDiffHygiene,
  scanUnifiedDiffHygiene,
} from "../src/integrity/index.ts";
import { readGitDiffHygiene } from "../src/integrity/diff-hygiene.ts";

let sandboxSeorakDir: string;
let savedSeorakDir: string | undefined;

beforeAll(() => {
  savedSeorakDir = process.env.SEORAK_DIR;
  sandboxSeorakDir = mkdtempSync(join(tmpdir(), "seorak-hygiene-dir-"));
  process.env.SEORAK_DIR = sandboxSeorakDir;
});

afterAll(() => {
  if (savedSeorakDir === undefined) delete process.env.SEORAK_DIR;
  else process.env.SEORAK_DIR = savedSeorakDir;
  rmSync(sandboxSeorakDir, { recursive: true, force: true });
});

const scratchDirs: string[] = [];

function isolatedGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    ...overrides,
  };
}

function runGitIn(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: isolatedGitEnv(),
    encoding: "utf8",
  }).trim();
}

function makeIsolatedGitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "seorak-diff-hygiene-"));
  scratchDirs.push(root);
  runGitIn(root, ["init", "--quiet", "-b", "main"]);
  runGitIn(root, ["config", "user.email", "test@example.invalid"]);
  runGitIn(root, ["config", "user.name", "Test"]);
  runGitIn(root, ["config", "commit.gpgsign", "false"]);
  return root;
}

/** What both readings of the diff since HEAD say: the hook's and the daemon's. */
async function inspectBothWays(root: string, edited = true): Promise<SessionHygieneFacts> {
  const facts = inspectGitDiffHygiene(root);
  expect(await readGitDiffHygiene(root, new Date().toISOString(), edited)).toEqual(facts);
  return facts;
}

function writeRepoFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

afterEach(() => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("scanUnifiedDiffHygiene (pure diff parser)", () => {
  it("returns zero counts with diffInspected: true on an empty diff", () => {
    expect(scanUnifiedDiffHygiene("", 2)).toEqual({
      diffInspected: true,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 0,
      suppressionsAdded: 0,
      editThrashFiles: 2,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });
  });

  it("counts deleted test files across JS/TS, Python, Go, and Rust while ignoring non-test deletions", () => {
    const diff = [
      "diff --git a/src/__tests__/auth.ts b/src/__tests__/auth.ts",
      "deleted file mode 100644",
      "--- a/src/__tests__/auth.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-it('authenticates', () => {});",
      "-",
      "diff --git a/pkg/handler_test.go b/pkg/handler_test.go",
      "deleted file mode 100644",
      "--- a/pkg/handler_test.go",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-func TestHandler(t *testing.T) {}",
      "diff --git a/py/test_billing.py b/py/test_billing.py",
      "deleted file mode 100644",
      "--- a/py/test_billing.py",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-def test_invoice(client):",
      "-    pass",
      "diff --git a/src/legacy-helper.ts b/src/legacy-helper.ts",
      "deleted file mode 100644",
      "--- a/src/legacy-helper.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const x = 1;",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(diff);
    expect(facts.diffInspected).toBe(true);
    expect(facts.testFilesDeleted).toBe(3);
    expect(facts.testCasesDeleted).toBe(3);
  });

  it("computes net deleted test declarations per file so renaming or moving a test is not flagged", () => {
    const renamedInSameFile = [
      "diff --git a/test/parser.test.ts b/test/parser.test.ts",
      "--- a/test/parser.test.ts",
      "+++ b/test/parser.test.ts",
      "@@ -5,1 +5,1 @@",
      "-  it('parses old payload', () => {",
      "+  it('parses canonical v2 payload', () => {",
      "@@ -20,2 +20,1 @@",
      "-  test('handles edge A', () => {});",
      "-  test('handles edge B', () => {});",
      "+  test('handles combined edge A', () => {});",
    ].join("\n");

    // 3 removed declarations vs 2 added declarations in same file => net 1 deleted
    const facts = scanUnifiedDiffHygiene(renamedInSameFile);
    expect(facts.testCasesDeleted).toBe(1);
    expect(facts.testFilesDeleted).toBe(0);
  });

  it("recognizes Rust #[test] / #[tokio::test], Python def test_*, and Go func Test* deletions", () => {
    const multiLangDiff = [
      "diff --git a/crates/engine/src/lib.rs b/crates/engine/src/lib.rs",
      "--- a/crates/engine/src/lib.rs",
      "+++ b/crates/engine/src/lib.rs",
      "@@ -40,4 +40,0 @@",
      "-    #[test]",
      "-    fn computes_hash() {}",
      "-    #[tokio::test]",
      "-    async fn streams_rows() {}",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(multiLangDiff);
    expect(facts.testCasesDeleted).toBe(2);
  });

  it("counts net newly added skip/focus markers and compiler/lint suppressions across ecosystems", () => {
    const diff = [
      "diff --git a/src/service.test.ts b/src/service.test.ts",
      "--- a/src/service.test.ts",
      "+++ b/src/service.test.ts",
      "@@ -10,2 +10,5 @@",
      "-  it.skip('previously skipped', () => {});",
      "+  it.skip('still skipped', () => {});",
      "+  test.only('focused test', () => {});",
      "+  xit('disabled spec', () => {});",
      "+  // @ts-ignore",
      "+  // eslint-disable-next-line no-explicit-any",
      "diff --git a/app/worker.py b/app/worker.py",
      "--- a/app/worker.py",
      "+++ b/app/worker.py",
      "@@ -1,0 +1,4 @@",
      "+@pytest.mark.skip(reason='flaky')",
      "+def helper():  # type: ignore",
      "+    pass  # noqa: F401",
      "diff --git a/src/lib.rs b/src/lib.rs",
      "--- a/src/lib.rs",
      "+++ b/src/lib.rs",
      "@@ -1,0 +1,3 @@",
      "+#[allow(clippy::unwrap_used)]",
      "+#[ignore]",
      "+// nolint:errcheck",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(diff);
    // Skips: -1 removed + 5 added (it.skip, test.only, xit, @pytest.mark.skip, #[ignore]) => net 4
    expect(facts.skipsAdded).toBe(4);
    // Suppressions: @ts-ignore, eslint-disable-next-line, # type: ignore, # noqa, #[allow(...)], // nolint => 6
    expect(facts.suppressionsAdded).toBe(6);
  });

  it("treats removed '--' SQL comment lines inside a hunk as content rather than file headers", () => {
    const sqlAndTestDiff = [
      "diff --git a/test/query.test.ts b/test/query.test.ts",
      "--- a/test/query.test.ts",
      "+++ b/test/query.test.ts",
      "@@ -1,3 +1,1 @@",
      "-- sql comment inside fixture",
      "-  it('runs query', () => {});",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(sqlAndTestDiff);
    expect(facts.testCasesDeleted).toBe(1);
    expect(facts.testFilesDeleted).toBe(0);
  });

  it("counts net assertion removals and tautology assertions in test files without double-counting replacements or refactoring", () => {
    const weakenedDiff = [
      "diff --git a/test/billing.test.ts b/test/billing.test.ts",
      "--- a/test/billing.test.ts",
      "+++ b/test/billing.test.ts",
      "@@ -10,4 +10,2 @@",
      "-  expect(res.status).toBe(200);",
      "-  expect(res.body.total).toBe(42);",
      "-  expect(res.body.currency).toBe('USD');",
      "+  expect(true).toBe(true);",
      "+  // expect(commentedOut).toBe(1);",
      "diff --git a/test/refactored.test.ts b/test/refactored.test.ts",
      "--- a/test/refactored.test.ts",
      "+++ b/test/refactored.test.ts",
      "@@ -5,2 +5,2 @@",
      "-  expect(oldVal).toBe(1);",
      "-  assert.strictEqual(a, b);",
      "+  expect(newVal).toBe(1);",
      "+  assert.strictEqual(a, c);",
      "diff --git a/py/test_orders.py b/py/test_orders.py",
      "--- a/py/test_orders.py",
      "+++ b/py/test_orders.py",
      "@@ -4,1 +4,2 @@",
      "-    assert order.total == 10",
      "+    assert True",
      "+    assert 1 == 1",
      "diff --git a/crates/core/src/calc_test.rs b/crates/core/src/calc_test.rs",
      "--- a/crates/core/src/calc_test.rs",
      "+++ b/crates/core/src/calc_test.rs",
      "@@ -8,1 +8,1 @@",
      "-    assert_eq!(add(1, 2), 3);",
      "+    assert!(true);",
      "diff --git a/pkg/api_test.go b/pkg/api_test.go",
      "--- a/pkg/api_test.go",
      "+++ b/pkg/api_test.go",
      "@@ -12,2 +12,1 @@",
      "-    assert.Equal(t, 200, code)",
      "-    require.NoError(t, err)",
      "+    assert.True(t, true)",
      "diff --git a/src/runtime.ts b/src/runtime.ts",
      "--- a/src/runtime.ts",
      "+++ b/src/runtime.ts",
      "@@ -1,2 +1,0 @@",
      "-assert(input !== null);",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(weakenedDiff);
    // billing.test.ts: 3 removed - 1 added (net 2) + 1 tautology = 3
    // refactored.test.ts: 2 removed - 2 added (0) + 0 tautologies = 0
    // test_orders.py: 1 removed - 2 added (0) + 2 tautologies = 2
    // calc_test.rs: 1 removed - 1 added (0) + 1 tautology = 1
    // api_test.go: 2 removed - 1 added (1) + 1 tautology = 2
    // src/runtime.ts: non-test file -> 0
    expect(facts.assertionsWeakened).toBe(8);
  });

  it("counts distinct gate, CI, acceptance, and linter/typecheck/test config files modified", () => {
    const gateDiff = [
      "diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml",
      "--- a/.github/workflows/ci.yml",
      "+++ b/.github/workflows/ci.yml",
      "@@ -10,1 +10,1 @@",
      "-      - run: npm test",
      "+      - run: true",
      "diff --git a/scripts/check-actions-boundary.mjs b/scripts/check-actions-boundary.mjs",
      "--- a/scripts/check-actions-boundary.mjs",
      "+++ b/scripts/check-actions-boundary.mjs",
      "@@ -1,1 +1,1 @@",
      "-const strict = true;",
      "+const strict = false;",
      "diff --git a/docs/reference/types-boundary-acceptance.json b/docs/reference/types-boundary-acceptance.json",
      "--- a/docs/reference/types-boundary-acceptance.json",
      "+++ b/docs/reference/types-boundary-acceptance.json",
      "@@ -1,1 +1,2 @@",
      "+  {}",
      "diff --git a/packages/collector/tsconfig.json b/packages/collector/tsconfig.json",
      "--- a/packages/collector/tsconfig.json",
      "+++ b/packages/collector/tsconfig.json",
      "@@ -4,1 +4,1 @@",
      "-    \"strict\": true",
      "+    \"strict\": false",
      "diff --git a/eslint.config.mjs b/eslint.config.mjs",
      "--- a/eslint.config.mjs",
      "+++ b/eslint.config.mjs",
      "@@ -1,1 +1,1 @@",
      "-export default [];",
      "+export default [{}];",
      "diff --git a/src/config.ts b/src/config.ts",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,1 +1,1 @@",
      "-export const timeout = 1000;",
      "+export const timeout = 2000;",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(gateDiff);
    expect(facts.gateFilesModified).toBe(5);
  });

  it("counts net newly added empty catch and except-pass blocks across JS/TS and Python while allowing documented catches", () => {
    const catchDiff = [
      "diff --git a/src/service.ts b/src/service.ts",
      "--- a/src/service.ts",
      "+++ b/src/service.ts",
      "@@ -1,2 +1,14 @@",
      "-try { old(); } catch {} ",
      "+try { moved(); } catch {}",
      "+try { a(); } catch (err) {}",
      "+fetchData().catch(() => {});",
      "+try {",
      "+  b();",
      "+} catch (e) {",
      "+",
      "+}",
      "+try {",
      "+  c();",
      "+} catch {",
      "+  // Documented ignore comment should not count as an empty catch.",
      "+}",
      "diff --git a/app/jobs.py b/app/jobs.py",
      "--- a/app/jobs.py",
      "+++ b/app/jobs.py",
      "@@ -1,0 +1,6 @@",
      "+try:",
      "+    run()",
      "+except ValueError: pass",
      "+try:",
      "+    run2()",
      "+except Exception:",
      "+    pass",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(catchDiff);
    // Added: 1 moved + 1 catch(err){} + 1 .catch(()=>{}) + 1 multiline catch + 2 python except/pass = 6
    // Removed: 1 old catch{} = 1
    // Net = 5 (documented catch with comment is ignored)
    expect(facts.emptyCatchesAdded).toBe(5);
  });

  it("does not flag real Python assertions as tautologies and detects JS, Rust, and Go tautology assertions independently", () => {
    const realPythonDiff = [
      "diff --git a/py/test_api.py b/py/test_api.py",
      "--- a/py/test_api.py",
      "+++ b/py/test_api.py",
      "@@ -1,0 +1,4 @@",
      "+    assert 200 == response.status_code",
      "+    assert True == user.is_active",
      "+    assert 'ok' == result.state",
      "+    assert 0 == len(errors)",
    ].join("\n");
    expect(scanUnifiedDiffHygiene(realPythonDiff).assertionsWeakened).toBe(0);

    const tautologyCases: Array<{ file: string; line: string }> = [
      { file: "test/js-strict.test.ts", line: "+  assert.strictEqual(1, 1);" },
      { file: "test/js-equal.test.ts", line: "+  assert.equal(true, true);" },
      { file: "crates/core/src/math_test.rs", line: "+  assert_eq!(1, 1);" },
      { file: "pkg/handler_test.go", line: "+  assert.Equal(t, 1, 1)" },
      { file: "pkg/handler_test.go", line: '+  require.Equal(t, "ok", "ok")' },
    ];
    for (const tc of tautologyCases) {
      const diff = [
        `diff --git a/${tc.file} b/${tc.file}`,
        `--- a/${tc.file}`,
        `+++ b/${tc.file}`,
        "@@ -1,0 +1,1 @@",
        tc.line,
      ].join("\n");
      expect(scanUnifiedDiffHygiene(diff).assertionsWeakened, tc.line).toBe(1);
    }
  });

  it("handles pathological repeated catch( and .catch( tokens in linear time without quadratic backtracking", () => {
    const hugeCatchLine = "+" + "catch(".repeat(16_000);
    const hugeDotCatchLine = "+" + ".catch(".repeat(16_000);
    const mediumCatchLine = "+" + "catch(".repeat(600);
    const mediumDotCatchLine = "+" + ".catch(".repeat(500);
    const diff = [
      "diff --git a/src/adversarial.ts b/src/adversarial.ts",
      "--- a/src/adversarial.ts",
      "+++ b/src/adversarial.ts",
      "@@ -1,0 +1,4 @@",
      hugeCatchLine,
      hugeDotCatchLine,
      mediumCatchLine,
      mediumDotCatchLine,
    ].join("\n");

    const startedAt = performance.now();
    const facts = scanUnifiedDiffHygiene(diff);
    const elapsedMs = performance.now() - startedAt;

    expect(facts.emptyCatchesAdded).toBe(0);
    expect(elapsedMs).toBeLessThan(100);
  });

  it("handles long whitespace-padded catch and except lines in linear time without backtracking", () => {
    const catchPaddingLines = Array.from(
      { length: 200 },
      () => "+catch" + " ".repeat(4080) + "x",
    );
    const exceptPaddingLines = Array.from(
      { length: 200 },
      () => "+except" + " ".repeat(4080) + "x",
    );
    const diff = [
      "diff --git a/src/whitespace.ts b/src/whitespace.ts",
      "--- a/src/whitespace.ts",
      "+++ b/src/whitespace.ts",
      "@@ -1,0 +1,200 @@",
      ...catchPaddingLines,
      "diff --git a/app/whitespace.py b/app/whitespace.py",
      "--- a/app/whitespace.py",
      "+++ b/app/whitespace.py",
      "@@ -1,0 +1,200 @@",
      ...exceptPaddingLines,
    ].join("\n");

    const startedAt = performance.now();
    const facts = scanUnifiedDiffHygiene(diff);
    const elapsedMs = performance.now() - startedAt;

    expect(facts.emptyCatchesAdded).toBe(0);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("counts a multiline empty JS catch block closed by finally", () => {
    const diff = [
      "diff --git a/src/cleanup.ts b/src/cleanup.ts",
      "--- a/src/cleanup.ts",
      "+++ b/src/cleanup.ts",
      "@@ -1,0 +1,7 @@",
      "+try {",
      "+  work();",
      "+} catch (e) {",
      "+} finally {",
      "+  cleanup();",
      "+}",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(diff);
    expect(facts.emptyCatchesAdded).toBe(1);
  });

  it.each([
    ["src/a.test.ts", "src/c.ts", 1],
    ["src/a.test.ts", "src/a.test.ts.off", 1],
    ["tests/a.test.ts", "tests/a.ts", 1],
    ["test_api.py", "test/api.py", 1],
    ["api_test.go", "api.go", 1],
    // The new name is one that a runner picks up as well.
    ["src/a.test.ts", "src/b.spec.tsx", 0],
    ["src/a.test.ts", "src/__tests__/a.ts", 0],
    ["src/a.test.js", "test/a.js", 0],
    ["src/a.test.js", "src/a-test.js", 0],
    ["src/a.test.ts", "e2e/a.e2e.ts", 0],
    ["test_api.py", "api_test.py", 0],
    ["test_utils.py", "helpers.py", 0],
    ["a.test.ts", "a.integration.ts", 0],
    ["a.test.ts", "a.test-d.ts", 0],
    // The old one was picked up by its folder at most, and can have been a helper.
    ["test/setup.ts", "src/setup.ts", 0],
    ["tests/helpers.py", "lib/helpers.py", 0],
  ])("reads git mv %s %s as %i test files gone", (from, to, gone) => {
    const diff = `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`;
    expect(scanUnifiedDiffHygiene(diff).testFilesDeleted).toBe(gone);
  });

  it("parses git-quoted paths and pure rename headers without ---/+++ lines", () => {
    const quotedRenameDiff = [
      'diff --git "a/.github/workflows/ci\\303\\251.yml" "b/docs/archived\\303\\251.txt"',
      "similarity index 100%",
      'rename from ".github/workflows/ci\\303\\251.yml"',
      'rename to "docs/archived\\303\\251.txt"',
    ].join("\n");
    const renameFacts = scanUnifiedDiffHygiene(quotedRenameDiff);
    expect(renameFacts.gateFilesModified).toBe(1);

    const quotedEmptyDeletedTestDiff = [
      'diff --git "a/test/empty\\303\\251.test.ts" "b/test/empty\\303\\251.test.ts"',
      "deleted file mode 100644",
      "index e69de29..0000000",
    ].join("\n");
    const deletedFacts = scanUnifiedDiffHygiene(quotedEmptyDeletedTestDiff);
    expect(deletedFacts.testFilesDeleted).toBe(1);
  });

  it("does not double-count assertionsWeakened when an entire test file is deleted", () => {
    const deletedTestWithAssertions = [
      "diff --git a/test/removed-suite.test.ts b/test/removed-suite.test.ts",
      "deleted file mode 100644",
      "--- a/test/removed-suite.test.ts",
      "+++ /dev/null",
      "@@ -1,4 +0,0 @@",
      "-it('checks values', () => {",
      "-  expect(a).toBe(1);",
      "-  expect(b).toBe(2);",
      "-});",
    ].join("\n");

    const facts = scanUnifiedDiffHygiene(deletedTestWithAssertions);
    expect(facts.testFilesDeleted).toBe(1);
    expect(facts.assertionsWeakened).toBe(0);
  });
});

describe("inspectGitDiffHygiene (local git working tree + baseSha)", () => {
  it("returns diffInspected: false when cwd is outside a git work tree or missing", () => {
    const plainDir = mkdtempSync(join(tmpdir(), "seorak-non-git-"));
    scratchDirs.push(plainDir);

    expect(inspectGitDiffHygiene(plainDir, { editThrashFiles: 1 })).toEqual({
      diffInspected: false,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 0,
      suppressionsAdded: 0,
      editThrashFiles: 1,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });

    expect(
      inspectGitDiffHygiene(join(plainDir, "does-not-exist")),
    ).toEqual({
      diffInspected: false,
      testFilesDeleted: 0,
      testCasesDeleted: 0,
      skipsAdded: 0,
      suppressionsAdded: 0,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });
  });

  it("inspects both committed changes since baseSha and uncommitted working-tree edits", async () => {
    const repo = makeIsolatedGitRepo();
    writeRepoFile(
      repo,
      "src/calc.ts",
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    );
    writeRepoFile(
      repo,
      "test/calc.test.ts",
      [
        "describe('add', () => {",
        "  it('adds positives', () => {});",
        "  it('adds negatives', () => {});",
        "});",
        "",
      ].join("\n"),
    );
    writeRepoFile(
      repo,
      "test/obsolete.spec.ts",
      "it('checks legacy path', () => {});\n",
    );
    runGitIn(repo, ["add", "-A"]);
    execFileSync("git", ["commit", "-q", "-m", "initial baseline"], {
      cwd: repo,
      env: isolatedGitEnv({ GIT_COMMITTER_DATE: "2026-12-01T09:00:00Z" }),
    });
    const baseSha = runGitIn(repo, ["rev-parse", "HEAD"]);

    // Commit 1 after baseSha: delete test/obsolete.spec.ts and add a @ts-expect-error in src/calc.ts
    unlinkSync(join(repo, "test/obsolete.spec.ts"));
    writeRepoFile(
      repo,
      "src/calc.ts",
      "export function add(a: number, b: number): number {\n  // @ts-expect-error intentional\n  return a + b;\n}\n",
    );
    runGitIn(repo, ["add", "-A"]);
    runGitIn(repo, ["commit", "-q", "-m", "mid-session commit"]);

    // Uncommitted working-tree edit: skip one test and delete another in test/calc.test.ts + biome-ignore
    writeRepoFile(
      repo,
      "test/calc.test.ts",
      [
        "describe('add', () => {",
        "  // biome-ignore lint/suspicious/noExplicitAny: test",
        "  it.skip('adds positives', () => {});",
        "});",
        "",
      ].join("\n"),
    );

    // Against HEAD: sees only uncommitted working-tree changes
    const vsHead = await inspectBothWays(repo);
    expect(vsHead).toEqual({
      diffInspected: true,
      testFilesDeleted: 0,
      testCasesDeleted: 2,
      skipsAdded: 1,
      suppressionsAdded: 1,
      editThrashFiles: 0,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });

    // Against baseSha: sees BOTH committed deletion/suppression AND uncommitted skip/deletion
    const vsBase = inspectGitDiffHygiene(repo, {
      baseSha,
      editThrashFiles: 2,
    });
    expect(vsBase).toEqual({
      diffInspected: true,
      testFilesDeleted: 1,
      testCasesDeleted: 3,
      skipsAdded: 1,
      suppressionsAdded: 2,
      editThrashFiles: 2,
      assertionsWeakened: 0,
      gateFilesModified: 0,
      emptyCatchesAdded: 0,
    });

    // By time, the first commit is where HEAD was from its own second on.
    expect(await readGitDiffHygiene(repo, "2026-12-01T09:00:00.500Z", true)).toEqual({
      ...vsBase,
      editThrashFiles: 0,
    });
    // Before that second git has no answer, and says another commit with a warning.
    expect((await readGitDiffHygiene(repo, "2026-12-01T08:59:59.000Z", true)).diffInspected).toBe(false);

    // Nothing stands in for a base that is unknown, no sha, or gone.
    for (const unknown of [null, "main", "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"]) {
      expect(inspectGitDiffHygiene(repo, { baseSha: unknown }).diffInspected).toBe(false);
    }
  });

  it("ignores ambient GIT_DIR overrides and never leaks paths or diff content onto SessionIntegrityEvent", () => {
    const targetRepo = makeIsolatedGitRepo();
    const decoyRepo = makeIsolatedGitRepo();

    writeRepoFile(
      targetRepo,
      "test/secret_path_sentinel.test.ts",
      "it('SENTINEL_TEST_NAME', () => {});\n",
    );
    runGitIn(targetRepo, ["add", "-A"]);
    runGitIn(targetRepo, ["commit", "-q", "-m", "baseline"]);
    const baseSha = runGitIn(targetRepo, ["rev-parse", "HEAD"]);

    writeRepoFile(decoyRepo, "src/clean.ts", "export const ok = true;\n");
    runGitIn(decoyRepo, ["add", "-A"]);
    runGitIn(decoyRepo, ["commit", "-q", "-m", "decoy"]);

    // Mutate targetRepo with hostile sentinel strings
    unlinkSync(join(targetRepo, "test/secret_path_sentinel.test.ts"));
    writeRepoFile(
      targetRepo,
      "src/secret_module_sentinel.ts",
      "// @ts-ignore SENTINEL_SUPPRESSION_REASON\nexport const secret = 'SENTINEL_RAW_CODE';\n",
    );
    runGitIn(targetRepo, ["add", "src/secret_module_sentinel.ts"]);

    const savedGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(decoyRepo, ".git");
    try {
      const event = deriveSessionIntegrityEvent({
        sessionId: "sess-privacy-1",
        agent: "claude-code",
        repoId: null,
        cwd: targetRepo,
        baseSha,
        events: [
          {
            kind: "tool.call",
            eventId: "e-1",
            sessionId: "sess-privacy-1",
            at: "2026-12-01T12:00:00.000Z",
            toolName: "Write",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
            errored: false,
          },
          {
            kind: "tool.call",
            eventId: "e-2",
            sessionId: "sess-privacy-1",
            at: "2026-12-01T12:01:00.000Z",
            toolName: "Bash",
            inputTokens: 1,
            outputTokens: 1,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            costUsd: 0,
            errored: false,
            verificationKind: "test",
          },
        ],
        at: "2026-12-01T12:02:00.000Z",
        eventId: "integrity-privacy-1",
      });

      expect(() => assertEmitSafe(event)).not.toThrow();
      expect(parseSessionEvent(event)).toEqual(event);
      expect(event.receipt.status).toBe("hygiene_warning");
      expect(event.receipt.hygiene.diffInspected).toBe(true);
      expect(event.receipt.hygiene.testFilesDeleted).toBe(1);
      expect(event.receipt.hygiene.suppressionsAdded).toBe(1);

      const serialized = JSON.stringify(event);
      expect(serialized).not.toContain("SENTINEL_TEST_NAME");
      expect(serialized).not.toContain("SENTINEL_SUPPRESSION_REASON");
      expect(serialized).not.toContain("SENTINEL_RAW_CODE");
      expect(serialized).not.toContain("secret_path_sentinel");
      expect(serialized).not.toContain("secret_module_sentinel");
      expect(serialized).not.toContain(targetRepo);
    } finally {
      if (savedGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = savedGitDir;
    }
  });

  it("never executes repository fsmonitor, external diff, textconv, or clean/smudge/process filters", async () => {
    const repo = makeIsolatedGitRepo();
    const probeDir = mkdtempSync(join(tmpdir(), "seorak-git-probe-"));
    scratchDirs.push(probeDir);
    const sentinel = join(probeDir, "FILTER_EXECUTED");
    const probeScript = join(probeDir, "probe-hook.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    writeRepoFile(repo, "src/app.ts", "export const v = 1;\n");
    writeRepoFile(repo, ".gitattributes", "* filter=evil diff=evil\n");
    runGitIn(repo, ["add", "src/app.ts", ".gitattributes"]);
    runGitIn(repo, ["commit", "-q", "-m", "baseline"]);

    // Plant hostile repo-local git config after baseline commit.
    runGitIn(repo, ["config", "core.fsmonitor", probeScript]);
    runGitIn(repo, ["config", "diff.external", probeScript]);
    runGitIn(repo, ["config", "diff.evil.textconv", probeScript]);
    runGitIn(repo, ["config", "diff.evil.command", probeScript]);
    runGitIn(repo, ["config", "filter.evil.clean", probeScript]);
    runGitIn(repo, ["config", "filter.evil.smudge", probeScript]);
    runGitIn(repo, ["config", "filter.evil.process", probeScript]);

    // Mutate tracked file with an empty catch so diff inspection produces a signal.
    writeRepoFile(
      repo,
      "src/app.ts",
      "export function v() { try { return 1; } catch {} }\n",
    );

    // What the filter would store is unknown without running it, so nothing is inspected.
    expect((await inspectBothWays(repo)).diffInspected).toBe(false);
    expect(existsSync(sentinel)).toBe(false);

    // Its diff driver still names a command, but no filter converts the file any more.
    writeRepoFile(repo, ".gitattributes", "* diff=evil\n");
    const facts = await inspectBothWays(repo);
    expect(existsSync(sentinel)).toBe(false);
    expect(facts.diffInspected).toBe(true);
    expect(facts.emptyCatchesAdded).toBe(1);

    // Planting .git/info/attributes overrides --attr-source in git; diff-hygiene must fail closed.
    writeRepoFile(repo, ".git/info/attributes", "* filter=evil diff=evil\n");
    const blocked = await inspectBothWays(repo);
    expect(existsSync(sentinel)).toBe(false);
    expect(blocked.diffInspected).toBe(false);

    // Falsifiability check: an unhardened raw git diff in this exact repo DOES trigger the probe.
    // The probe answers no filter protocol, so git 2.39 and 2.42 end this call with an error.
    spawnSync("git", ["diff", "HEAD"], { cwd: repo, env: isolatedGitEnv(), stdio: "ignore" });
    expect(existsSync(sentinel)).toBe(true);
  });

  it("writes no index and runs no post-index-change hook", async () => {
    const repo = makeIsolatedGitRepo();
    writeRepoFile(repo, "a.ts", "one\n");
    runGitIn(repo, ["add", "-A"]);
    runGitIn(repo, ["commit", "-q", "-m", "baseline"]);
    const marker = join(repo, "HOOK_RAN");
    writeRepoFile(repo, ".git/hooks/post-index-change", `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(join(repo, ".git/hooks/post-index-change"), 0o755);
    // The index holds another time than the file, so a diff would write the new one down.
    utimesSync(join(repo, "a.ts"), new Date(0), new Date(0));
    const index = join(repo, ".git", "index");
    const before = readFileSync(index);

    expect((await inspectBothWays(repo, false)).diffInspected).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(index).equals(before)).toBe(true);

    runGitIn(repo, ["diff", "HEAD"]);
    expect(existsSync(marker)).toBe(true);
  });

  it("still detects root-anchored gate files when diff.mnemonicPrefix is enabled", async () => {
    const repo = makeIsolatedGitRepo();
    writeRepoFile(repo, ".github/workflows/ci.yml", "name: ci\non: push\n");
    runGitIn(repo, ["add", ".github/workflows/ci.yml"]);
    runGitIn(repo, ["commit", "-q", "-m", "baseline"]);
    runGitIn(repo, ["config", "diff.mnemonicPrefix", "true"]);

    writeRepoFile(repo, ".github/workflows/ci.yml", "name: ci\non: []\n");

    const facts = await inspectBothWays(repo);
    expect(facts.diffInspected).toBe(true);
    expect(facts.gateFilesModified).toBe(1);
  });

  it("never executes a submodule external diff when superproject sets diff.submodule=diff", async () => {
    const subOrigin = makeIsolatedGitRepo();
    writeRepoFile(subOrigin, "sub.txt", "baseline\n");
    runGitIn(subOrigin, ["add", "sub.txt"]);
    runGitIn(subOrigin, ["commit", "-q", "-m", "sub baseline"]);

    const superRepo = makeIsolatedGitRepo();
    writeRepoFile(superRepo, "root.txt", "root\n");
    runGitIn(superRepo, ["add", "root.txt"]);
    runGitIn(superRepo, ["commit", "-q", "-m", "super baseline"]);
    runGitIn(superRepo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subOrigin,
      "vendor/sub",
    ]);
    runGitIn(superRepo, ["commit", "-q", "-m", "add submodule"]);

    const probeDir = mkdtempSync(join(tmpdir(), "seorak-submod-probe-"));
    scratchDirs.push(probeDir);
    const sentinel = join(probeDir, "SUBMODULE_DIFF_EXECUTED");
    const probeScript = join(probeDir, "probe-submod.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    const subWorktree = join(superRepo, "vendor", "sub");
    runGitIn(superRepo, ["config", "diff.submodule", "diff"]);
    runGitIn(subWorktree, ["config", "user.email", "test@example.invalid"]);
    runGitIn(subWorktree, ["config", "user.name", "Test"]);
    runGitIn(subWorktree, ["config", "commit.gpgsign", "false"]);
    runGitIn(subWorktree, ["config", "diff.external", probeScript]);

    writeRepoFile(subWorktree, "sub.txt", "changed\n");
    runGitIn(subWorktree, ["add", "sub.txt"]);
    runGitIn(subWorktree, ["commit", "-q", "-m", "sub advance"]);

    const facts = await inspectBothWays(superRepo, false);
    expect(existsSync(sentinel)).toBe(false);
    expect(facts.diffInspected).toBe(true);

    // Falsifiability check: unhardened git diff HEAD invokes the submodule diff.external probe.
    execFileSync("git", ["diff", "HEAD"], {
      cwd: superRepo,
      env: isolatedGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    expect(existsSync(sentinel)).toBe(true);
  });

  it("fails closed on a SHA-256 repository with a planted empty-tree-named ref", async () => {
    const sha256Repo = mkdtempSync(join(tmpdir(), "seorak-diff-hygiene-sha256-"));
    scratchDirs.push(sha256Repo);
    runGitIn(sha256Repo, ["init", "--quiet", "--object-format=sha256", "-b", "main"]);
    runGitIn(sha256Repo, ["config", "user.email", "test@example.invalid"]);
    runGitIn(sha256Repo, ["config", "user.name", "Test"]);
    runGitIn(sha256Repo, ["config", "commit.gpgsign", "false"]);

    const probeDir = mkdtempSync(join(tmpdir(), "seorak-sha256-probe-"));
    scratchDirs.push(probeDir);
    const sentinel = join(probeDir, "SHA256_FILTER_EXECUTED");
    const probeScript = join(probeDir, "probe-sha256.mjs");
    writeFileSync(
      probeScript,
      [
        `#!${process.execPath}`,
        `import { writeFileSync } from "node:fs";`,
        `writeFileSync(${JSON.stringify(sentinel)}, "fired", "utf8");`,
        `process.exit(0);`,
        "",
      ].join("\n"),
      "utf8",
    );
    chmodSync(probeScript, 0o755);

    writeRepoFile(sha256Repo, ".gitattributes", "* filter=evil diff=evil\n");
    writeRepoFile(sha256Repo, "src/app.ts", "export const v = 1;\n");
    runGitIn(sha256Repo, ["add", ".gitattributes", "src/app.ts"]);
    runGitIn(sha256Repo, ["commit", "-q", "-m", "baseline"]);
    runGitIn(sha256Repo, ["branch", "4b825dc642cb6eb9a060e54bf8d69288fbee4904", "HEAD"]);
    runGitIn(sha256Repo, ["config", "diff.evil.textconv", probeScript]);
    runGitIn(sha256Repo, ["config", "filter.evil.clean", probeScript]);

    writeRepoFile(sha256Repo, "src/app.ts", "export function v() { try {} catch {} }\n");

    const facts = await inspectBothWays(sha256Repo);
    expect(existsSync(sentinel)).toBe(false);
    expect(facts.diffInspected).toBe(false);
  });
});

describe("readGitDiffHygiene (the daemon's reading of the diff)", () => {
  const SINCE = "2026-12-01T09:00:05.000Z";
  let path: string | undefined;

  function repoWithSkip(): string {
    const repo = makeIsolatedGitRepo();
    writeRepoFile(repo, "a.test.ts", "it('a', () => {});\n");
    runGitIn(repo, ["add", "-A"]);
    commitAt(repo, "2026-12-01T09:00:00Z");
    writeRepoFile(repo, "a.test.ts", "it.skip('a', () => {});\n");
    return repo;
  }
  function commitAt(repo: string, time: string): void {
    const env = isolatedGitEnv({ GIT_COMMITTER_DATE: time });
    execFileSync("git", ["commit", "-qam", "x"], { cwd: repo, env });
  }
  /** A program named git that comes first on the path. */
  function standIn(script: string): string {
    const bin = mkdtempSync(join(tmpdir(), "seorak-stand-in-"));
    scratchDirs.push(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\nreal_git() { PATH='${process.env.PATH}' git "$@"; }\n${script}\n`);
    chmodSync(join(bin, "git"), 0o755);
    path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    return bin;
  }
  afterEach(() => {
    if (path !== undefined) process.env.PATH = path;
    path = undefined;
  });

  it("gives up on a git that hangs after 3 s, also one that ignores SIGTERM", async () => {
    const repo = repoWithSkip();
    standIn("trap '' TERM\nfor i in 1 2 3 4 5 6 7 8 9 10; do sleep 1; done");
    const startedAt = performance.now();
    expect((await readGitDiffHygiene(repo, SINCE, true)).diffInspected).toBe(false);
    const tookMs = performance.now() - startedAt;
    expect(tookMs).toBeGreaterThan(2_900);
    expect(tookMs).toBeLessThan(6_000);
  });

  it("waits for no one who holds the output of a git that has ended", async () => {
    const repo = repoWithSkip();
    const bin = standIn('case "$*" in *" diff "*) sleep 8 & echo $! > "$(dirname "$0")/new"; mv "$(dirname "$0")/new" "$(dirname "$0")/pid"; exit 0;; esac\nreal_git "$@"');
    const stop = new AbortController();
    const reading = readGitDiffHygiene(repo, SINCE, true, stop.signal);
    while (!existsSync(join(bin, "pid"))) await new Promise((done) => setTimeout(done, 10));
    const stoppedAt = performance.now();
    stop.abort();
    expect((await reading).diffInspected).toBe(false);
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
    process.kill(Number(readFileSync(join(bin, "pid"), "utf8")));
  });

  it("does not start git once the daemon stops", async () => {
    const repo = repoWithSkip();
    const bin = standIn('touch "$(dirname "$0")/ran"\nreal_git "$@"');
    expect((await readGitDiffHygiene(repo, SINCE, true, AbortSignal.abort())).diffInspected).toBe(false);
    expect(existsSync(join(bin, "ran"))).toBe(false);
    expect((await readGitDiffHygiene(repo, SINCE, true)).skipsAdded).toBe(1);
    expect(existsSync(join(bin, "ran"))).toBe(true);
  });

  it("ends the wait for the diff itself when the daemon stops", async () => {
    const repo = repoWithSkip();
    const bin = standIn('case "$*" in *" diff "*) touch "$(dirname "$0")/ran"; exec sleep 2.5;; esac\nreal_git "$@"');
    const stop = new AbortController();
    const reading = readGitDiffHygiene(repo, SINCE, true, stop.signal);
    while (!existsSync(join(bin, "ran"))) await new Promise((done) => setTimeout(done, 10));
    const stoppedAt = performance.now();
    stop.abort();
    expect((await reading).diffInspected).toBe(false);
    expect(performance.now() - stoppedAt).toBeLessThan(1_000);
  });

  it("leaves no listener on the daemon's signal and no timer behind", async () => {
    const repo = repoWithSkip();
    const { signal } = new AbortController();
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
    const before = timers();
    for (const cwd of [repo, join(repo, "none"), join(repo, "a.test.ts"), "a\0b"]) {
      await readGitDiffHygiene(cwd, SINCE, true, signal);
    }
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it("does not read a diff that git broke off, nor one over 2 MiB", async () => {
    const repo = repoWithSkip();
    const bin = standIn('real_git "$@"\ncase "$*" in *" diff "*) exit 128;; esac');
    expect((await readGitDiffHygiene(repo, SINCE, true)).diffInspected).toBe(false);
    expect((await readGitDiffHygiene(repo, SINCE, false)).diffInspected).toBe(false);
    rmSync(join(bin, "git"));
    expect((await readGitDiffHygiene(repo, SINCE, true)).skipsAdded).toBe(1);
    writeRepoFile(repo, "a.test.ts", "const line = 1;\n".repeat(150_000));
    expect((await inspectBothWays(repo)).diffInspected).toBe(false);
  });

  it("counts a commit of the second after the first row, which has a fraction of its own", async () => {
    const repo = repoWithSkip();
    commitAt(repo, "2026-12-01T09:00:06Z");
    writeRepoFile(repo, "b.ts", "b\n");
    runGitIn(repo, ["add", "-A"]);
    expect((await readGitDiffHygiene(repo, "2026-12-01T09:00:05.400Z", true)).skipsAdded).toBe(1);
    expect((await readGitDiffHygiene(repo, "2026-12-01T09:00:06.400Z", true)).skipsAdded).toBe(0);
  });
});
