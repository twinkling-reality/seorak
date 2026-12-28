import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "node:test";

import { ACCEPTANCE_PATH, checkActionsBoundary, destructiveGitArray, scriptFindings } from "./check-actions-boundary.mjs";
import ts from "typescript";

const SRC = "packages/collector/src";
const made = [];
afterEach(() => {
  while (made.length > 0) rmSync(made.pop(), { recursive: true, force: true });
});

/** The smallest tree the gate passes: the three roots, the floor reached, nothing declared. */
const BASE = {
  "daemon.ts": 'import "./local-projection-thread.ts";\nimport "./resources/scanner.ts";\nimport "./actions/request.ts";\n',
  "machine-daemon.ts": "",
  "local-projection-worker.ts": "",
  "local-projection-thread.ts": "",
  "resources/scanner.ts": 'import "./platform/exec.ts";\n',
  "resources/platform/exec.ts": "",
  "actions/request.ts": "",
};

/** A fresh repository with `files` under the collector's src, `types` under the types package, `extra` by repository path, and an acceptance file. */
function tree(files = {}, { entries = [], gitSpawners = [], types = {}, raw = null, extra = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "seorak-actions-boundary-")));
  made.push(root);
  const write = (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  for (const [name, text] of Object.entries({ ...BASE, ...files })) {
    if (text !== null) write(join(root, SRC, name), text);
  }
  write(join(root, "packages/types/src/index.ts"), "export const VERSION = 1;\n");
  for (const [name, text] of Object.entries(types)) write(join(root, "packages/types/src", name), text);
  for (const [name, text] of Object.entries(extra)) write(join(root, name), text);
  const acceptance = raw ?? {
    schemaVersion: 1,
    gitSpawners,
    entries: entries.map((entry) => ({
      check: "actions-boundary",
      count: 1,
      owns: "a place this fixture made",
      why: "a fixture",
      acceptedOn: "2026-12-09",
      falsifiedWhen: "never",
      ...entry,
    })),
  };
  write(join(root, ACCEPTANCE_PATH), JSON.stringify(acceptance));
  return root;
}

function run(root) {
  const result = checkActionsBoundary({ repositoryRoot: root });
  return {
    problems: result.problems,
    undeclared: result.reconciliation.undeclared.map((finding) => finding.key),
    details: result.reconciliation.undeclared.map((finding) => finding.detail).join("\n"),
    stale: result.reconciliation.stale.map((entry) => entry.key),
    accepted: result.reconciliation.accepted.map((finding) => finding.key),
    runnerSet: result.runnerSet,
  };
}

function clean(root) {
  const result = run(root);
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.undeclared, []);
  assert.deepEqual(result.stale, []);
  return result;
}

describe("the base fixture", () => {
  test("passes with nothing declared", () => {
    clean(tree());
  });
});

describe("rule A: what the daemons reach", () => {
  test("a daemon reaching the runner through a module fails, and the finding names the chain", () => {
    const result = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./a.ts";\n`, "a.ts": 'import { run } from "./actions/runner.ts";\n', "actions/runner.ts": "export const run = 1;\n" }));
    assert.deepEqual(result.undeclared, ["reach::actions/runner.ts"]);
    assert.match(result.details, /actions\/runner\.ts <- a\.ts <- daemon\.ts/);
  });

  test("so do `export ... from` and a literal `import()`", () => {
    const viaExport = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}export * from "./actions/remove.ts";\n`, "actions/remove.ts": "" }));
    assert.deepEqual(viaExport.undeclared, ["reach::actions/remove.ts"]);
    const viaImport = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}await import("./actions/runner.ts");\n`, "actions/runner.ts": "" }));
    assert.deepEqual(viaImport.undeclared, ["reach::actions/runner.ts"]);
  });

  test("a non-literal `import()` or a `require()` in reach is a finding, since the walk cannot see past it", () => {
    const result = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}const where = "./x.ts";\nawait import(where);\nrequire("./y");\n` }));
    assert.equal(result.undeclared.filter((key) => key.startsWith("reach-blind::daemon.ts::")).length, 2);
  });

  test("`import type` from the runner passes, and `import { type X }` does not, since it still loads the module", () => {
    clean(tree({ "daemon.ts": `${BASE["daemon.ts"]}import type { Run } from "./actions/remove.ts";\n`, "actions/remove.ts": "" }));
    const named = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}import { type Run } from "./actions/remove.ts";\n`, "actions/remove.ts": "" }));
    assert.deepEqual(named.undeclared, ["reach::actions/remove.ts"]);
  });

  test("the projection worker is a root of its own", () => {
    const result = run(tree({ "local-projection-worker.ts": 'import "./actions/runner.ts";\n', "actions/runner.ts": "" }));
    assert.deepEqual(result.undeclared, ["reach::actions/runner.ts"]);
  });

  test("a walk that stops reaching the floor has gone blind, and fails", () => {
    const result = run(tree({ "daemon.ts": 'import "./local-projection-thread.ts";\nimport "./actions/request.ts";\n' }));
    assert.equal(result.problems.length, 2);
    assert.match(result.problems.join("\n"), /no longer reaches packages\/collector\/src\/resources\/scanner\.ts/);
  });

  test("an unresolved relative import in reach is a finding", () => {
    const result = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./missing.ts";\n` }));
    assert.equal(result.undeclared.length, 1);
    assert.match(result.details, /resolves to no file/);
  });

  test("@seorak/types is walked", () => {
    const result = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}import { kill } from "@seorak/types/signals";\n` }, { types: { "signals.ts": "export function kill(pid: number) { process.kill(pid, 9); }\n" } }));
    assert.deepEqual(result.undeclared, ["signal::../../types/src/signals.ts::kill::process.kill(pid, 9)"]);
  });

  test("a signal in reach fails; a signal-0 probe, which sends none, passes", () => {
    const signals = run(tree({ "local-projection-thread.ts": "export function stop(pid: number, child: { kill(): void }) {\n  process.kill(pid, 9);\n  process.kill(pid);\n  child.kill();\n}\nexport function alive(pid: number) {\n  process.kill(pid, 0);\n}\n" }));
    assert.deepEqual(signals.undeclared, [
      "signal::local-projection-thread.ts::stop::process.kill(pid, 9)",
      "signal::local-projection-thread.ts::stop::process.kill(pid)",
      "signal::local-projection-thread.ts::stop::child.kill()",
    ]);
  });

  test("the same signal outside the daemons' reach is not rule A's", () => {
    clean(tree({ "cli.ts": "export function stop(pid: number) {\n  process.kill(pid, 9);\n}\n" }));
  });

  test("a declared signal passes, and a second one beside it fails", () => {
    const killGroup = { key: 'signal::resources/platform/exec.ts::killGroup::process.kill(-pid, "SIGKILL")' };
    const exec = 'function killGroup(pid: number) {\n  process.kill(-pid, "SIGKILL");\n}\n';
    const one = clean(tree({ "resources/platform/exec.ts": exec }, { entries: [killGroup] }));
    assert.deepEqual(one.accepted, [killGroup.key]);
    const two = run(tree({ "resources/platform/exec.ts": `${exec}function other(pid: number) {\n  process.kill(pid, "SIGTERM");\n}\n` }, { entries: [killGroup] }));
    assert.deepEqual(two.undeclared, ['signal::resources/platform/exec.ts::other::process.kill(pid, "SIGTERM")']);
  });

  test("a signal command spawned anywhere fails", () => {
    const result = run(tree({ "resources/scanner.ts": `${BASE["resources/scanner.ts"]}import { spawnSync } from "node:child_process";\nexport function stop() {\n  spawnSync("pkill", ["x"]);\n}\n` }));
    assert.deepEqual(result.undeclared, ['spawn::resources/scanner.ts::stop::spawnSync("pkill", ...) [it runs `pkill`, a signal command]']);
    assert.match(result.details, /a signal command/);
  });
});

describe("rule B: removal on a path", () => {
  test("each import form rule B reads reaches a removal API", () => {
    const source = [
      'import { unlinkSync, rmSync as remove, promises as p } from "node:fs";',
      'import * as fs from "node:fs";',
      'import fsDefault from "fs";',
      'import { rm } from "node:fs/promises";',
      'import * as fsp from "fs/promises";',
      'import { unlink } from "node:fs";',
      "export function f(a: string, b: string) {",
      "  unlinkSync(a);",
      "  remove(a);",
      "  fs.renameSync(a, b);",
      "  fsDefault.rmdirSync(a);",
      "  fs.promises.truncate(a);",
      "  p.rm(a);",
      "  rm(a);",
      "  fsp.unlink(a);",
      "  unlink(a, () => {});",
      "}",
    ].join("\n");
    const result = run(tree({ "cli.ts": source }));
    assert.deepEqual(result.undeclared, [
      "removal::cli.ts::f::unlinkSync(a)",
      "removal::cli.ts::f::remove(a)",
      "removal::cli.ts::f::fs.renameSync(a, b)",
      "removal::cli.ts::f::fsDefault.rmdirSync(a)",
      "removal::cli.ts::f::fs.promises.truncate(a)",
      "removal::cli.ts::f::p.rm(a)",
      "removal::cli.ts::f::rm(a)",
      "removal::cli.ts::f::fsp.unlink(a)",
      "removal::cli.ts::f::unlink(a, () => {})",
    ]);
  });

  test("a removal API held as a value is a finding", () => {
    const result = run(tree({ "cli.ts": 'import * as fs from "node:fs";\nimport { unlinkSync } from "node:fs";\nexport const del = unlinkSync;\nexport function g(remove = fs.rmSync) {\n  return [remove];\n}\nexport const all = fs;\n' }));
    // `remove`, the name the escaped `fs.rmSync` is given, is then put in an array: a use the gate cannot follow.
    // A namespace held as a value is not followed, so its key says where it went and that it is not followed.
    assert.deepEqual(result.undeclared, [
      "escape::cli.ts::<module>::unlinkSync: it is exported as `del`",
      "escape::cli.ts::g::fs.rmSync as the default of `remove`",
      "escape::cli.ts::<module>::fs: it is exported as `all`",
      "escape::cli.ts::g::remove: it is put in an array",
    ]);
  });

  test("made here: a path created exclusively (written or opened with `x`, made by `mkdir`) or returned by mkdtemp earlier in the same function passes (H4 S7: a plain write no longer counts)", () => {
    clean(tree({ "cli.ts": [
      'import { mkdtempSync, openSync, rmSync, unlinkSync, writeFileSync, mkdirSync, rmdirSync } from "node:fs";',
      "export function f(a: string) {",
      "  writeFileSync(a, \"x\", { flag: \"wx\" });",
      "  unlinkSync(a);",
      "  const dir = mkdtempSync(\"/tmp/x-\");",
      "  rmSync(dir, { recursive: true });",
      "  mkdirSync(a + \"/d\");",
      "  rmdirSync(a + \"/d\");",
      "  openSync(a + \".w\", \"wx\");",
      "  unlinkSync(a + \".w\");",
      "}",
    ].join("\n") }));
  });

  test("not made here: another function's write, a removal before the write, or an append does not count", () => {
    const result = run(tree({ "cli.ts": [
      'import { openSync, unlinkSync, writeFileSync } from "node:fs";',
      "export function write(a: string) {",
      "  writeFileSync(a, \"x\");",
      "}",
      "export function remove(a: string) {",
      "  unlinkSync(a);",
      "}",
      "export function early(a: string) {",
      "  unlinkSync(a);",
      "  writeFileSync(a, \"x\");",
      "}",
      "export function append(a: string) {",
      "  openSync(a, \"a\");",
      "  unlinkSync(a);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["removal::cli.ts::remove::unlinkSync(a)", "removal::cli.ts::early::unlinkSync(a)", "removal::cli.ts::append::unlinkSync(a)"]);
  });

  test("replace: a rename whose source was made here, and one whose source was not, both fail without an entry (H4 S7: a replace declares its destination)", () => {
    const result = run(tree({ "cli.ts": [
      'import { renameSync, writeFileSync } from "node:fs";',
      "export function save(path: string) {",
      "  writeFileSync(path + \".tmp\", \"x\", { flag: \"wx\" });",
      "  renameSync(path + \".tmp\", path);",
      "}",
      "export function move(path: string) {",
      "  renameSync(path, path + \".old\");",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ['removal::cli.ts::save::renameSync(path + ".tmp", path)', 'removal::cli.ts::move::renameSync(path, path + ".old")']);
  });

  test("a declared site passes; a line shift changes nothing; an entry that matches nothing, or a different count, fails", () => {
    const entry = { key: "removal::cli.ts::f::unlinkSync(a)" };
    const one = 'import { unlinkSync } from "node:fs";\nexport function f(a: string) {\n  unlinkSync(a);\n}\n';
    clean(tree({ "cli.ts": one }, { entries: [entry] }));
    clean(tree({ "cli.ts": `\n\n\n${one}` }, { entries: [entry] }));
    assert.deepEqual(run(tree({}, { entries: [entry] })).stale, [entry.key]);
    const twice = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nexport function f(a: string) {\n  unlinkSync(a);\n  unlinkSync(a);\n}\n' }, { entries: [entry] }));
    assert.deepEqual(twice.problems, ["removal::cli.ts::f::unlinkSync(a) matches 2 site(s), and its entry declares 1"]);
  });

  test("an entry must say what it owns and how many sites it covers", () => {
    const result = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nexport function f(a: string) {\n  unlinkSync(a);\n}\n' }, { entries: [{ key: "removal::cli.ts::f::unlinkSync(a)", owns: "", count: 0 }] }));
    assert.deepEqual(result.problems, [
      "docs/reference/actions-boundary-acceptance.json: removal::cli.ts::f::unlinkSync(a) says nothing about what it owns",
      "docs/reference/actions-boundary-acceptance.json: removal::cli.ts::f::unlinkSync(a) has no count",
    ]);
  });

  test("the runner's own modules are exempt, and a module under src/actions the daemons reach is not", () => {
    const files = {
      "actions/runner.ts": 'import "./remove.ts";\nimport "./request.ts";\n',
      "actions/remove.ts": 'import { rmSync } from "node:fs";\nexport function remove(a: string) {\n  rmSync(a, { recursive: true });\n}\n',
      "actions/request.ts": 'import { unlinkSync } from "node:fs";\nexport function retire(a: string) {\n  unlinkSync(a);\n}\n',
    };
    const result = run(tree(files));
    assert.deepEqual(result.runnerSet, ["actions/remove.ts", "actions/runner.ts"]);
    assert.deepEqual(result.undeclared, ["removal::actions/request.ts::retire::unlinkSync(a)"]);
  });
});

describe("rule C: spawns", () => {
  const spawning = (body, imports = 'import { exec, execFile, spawn, spawnSync } from "node:child_process";') =>
    `${imports}\nexport function f(a: string) {\n${body}\n}\n`;

  test("a removing command, a shell, `exec`, or `shell: true` fails", () => {
    const result = run(tree({ "cli.ts": spawning('  spawn("rm", [a]);\n  spawnSync("/bin/rm", [a]);\n  execFile("trash", [a]);\n  exec("ls");\n  spawn("ls", [a], { shell: true });\n  spawn("zsh", [a]);') }));
    assert.deepEqual(result.undeclared, [
      'spawn::cli.ts::f::spawn("rm", ...) [it runs `rm`, a removing command]',
      'spawn::cli.ts::f::spawnSync("/bin/rm", ...) [it runs `/bin/rm`, a removing command]',
      'spawn::cli.ts::f::execFile("trash", ...) [it runs `trash`, a removing command]',
      'spawn::cli.ts::f::exec("ls", ...) [`exec` always runs a shell]',
      'spawn::cli.ts::f::spawn("ls", ...) [its options set `shell`]',
      'spawn::cli.ts::f::spawn("zsh", ...) [it runs `zsh`, a shell or script runner]',
    ]);
  });

  test("a plain command passes, through a const, an outer function's const, or a `let` it reads whole; `x ?? CONST` reads both sides (H5 S8: `ls`, since `top` is not a listed read-only tool)", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      'const PS = "/bin/ps";',
      "export function make(deps: { lsof?: string }) {",
      '  const lsof = deps.lsof ?? "/usr/sbin/lsof";',
      '  let top = "/bin/ls";',
      '  if (deps.lsof === undefined) top = "/usr/bin/vm_stat";',
      "  return function inner() {",
      "    spawnSync(lsof, []);",
      "    spawnSync(PS, []);",
      "    spawnSync(top, []);",
      "  };",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["spawn::cli.ts::inner::spawnSync(lsof, ...) [its command cannot be resolved; its command may be `/usr/sbin/lsof` or what `deps.lsof` holds]"]);
  });

  test("a command it cannot resolve fails, and so does osascript when undeclared", () => {
    const result = run(tree({ "cli.ts": spawning('  spawn(a, []);\n  spawn("osascript", ["-e", a]);') }));
    assert.deepEqual(result.undeclared, ["spawn::cli.ts::f::spawn(a, ...) [its command cannot be resolved]", 'spawn::cli.ts::f::spawn("osascript", ...) [it runs `osascript`, a shell or script runner]']);
  });

  test("runCapture is checked at its callers; its own inner spawn is not", () => {
    const exec = 'import { spawn } from "node:child_process";\nexport function runCapture(file: string, args: string[]) {\n  return spawn(file, args, { detached: true });\n}\n';
    clean(tree({ "resources/platform/exec.ts": exec, "resources/scanner.ts": 'import { runCapture } from "./platform/exec.ts";\nexport function ps() {\n  return runCapture("/bin/ps", []);\n}\n' }));
    const rm = run(tree({ "resources/platform/exec.ts": exec, "resources/scanner.ts": 'import { runCapture } from "./platform/exec.ts";\nexport function bad(a: string) {\n  return runCapture("rm", [a]);\n}\n' }));
    assert.deepEqual(rm.problems.filter((problem) => problem.includes("floor")), []);
    assert.deepEqual(rm.undeclared, ['spawn::resources/scanner.ts::bad::runCapture("rm", ...) [it runs `rm`, a removing command]']);
  });

  test("a declared osascript site's script is read whole, and a removing call in it fails", () => {
    const notify = (script) => `import { spawnSync } from "node:child_process";\nconst SCRIPT = \`${script}\`;\nexport function f(a: string) {\n  spawnSync("osascript", ["-e", SCRIPT, a]);\n}\n`;
    const entry = { key: 'spawn::cli.ts::f::spawnSync("osascript", ...) [it runs `osascript`, a shell or script runner]', script: { file: "cli.ts", symbol: "SCRIPT", language: "applescript" } };
    clean(tree({ "cli.ts": notify("display notification (item 1 of argv)") }, { entries: [entry] }));
    const bad = run(tree({ "cli.ts": notify("do shell script (item 1 of argv)") }, { entries: [entry] }));
    assert.deepEqual(bad.problems, [
      `${entry.key}: the script it runs holds \`do shell script\``,
      `${entry.key}: the script it runs holds \`do shell script (item 1 of argv)\`, which the AppleScript allowlist does not take`,
    ]);
  });

  test("a JXA script is followed into the functions it carries, and an unlisted C binding or a removal in them fails", () => {
    const helper = "export function walk(p) {\n  var m = new Map();\n  m.delete(p);\n  return $.NSFileManager.defaultManager.removeItemAtPathError(p, null);\n}\n";
    const darwin = [
      'import { runCapture } from "./exec.ts";',
      'import { walk } from "./walker.ts";',
      "const LIST = String.raw`ObjC.import('Foundation');\nObjC.bindFunction('unlink', ['int', ['char *']]);`;",
      "const WEIGHT = 3 * 2;",
      "export function script(): string {",
      "  return `${LIST}\\n${walk.toString()}\\nvar w = ${WEIGHT};`;",
      "}",
      "export function measure() {",
      '  return runCapture("/usr/bin/osascript", ["-l", "JavaScript", "-e", script()]);',
      "}",
    ].join("\n");
    const entry = { key: 'spawn::resources/platform/darwin.ts::measure::runCapture("/usr/bin/osascript", ...) [it runs `/usr/bin/osascript`, a shell or script runner]', script: { file: "resources/platform/darwin.ts", symbol: "script", language: "jxa", boundFunctions: ["open"], frameworks: ["Foundation"] } };
    const result = run(tree({
      "resources/platform/exec.ts": 'import { spawn } from "node:child_process";\nexport function runCapture(file: string, args: string[]) {\n  return spawn(file, args);\n}\n',
      "resources/platform/walker.ts": helper,
      "resources/platform/darwin.ts": darwin,
    }, { entries: [entry] }));
    assert.deepEqual(result.problems, [
      `${entry.key}: the script it runs holds \`removeItemAtPath\``,
      `${entry.key}: the script it runs binds the C function \`unlink\`, which the entry does not list`,
      `${entry.key}: the script it runs uses \`$.NSFileManager\`, which the entry does not list`,
    ]);
  });

  test("the script scan's words: `delete` is AppleScript's, not a Map's", () => {
    assert.deepEqual(scriptFindings("multi.delete(entry.inode);", { language: "jxa" }), []);
    assert.deepEqual(scriptFindings("delete every file of folder x", { language: "applescript" }), ["holds `delete`", "holds `delete every file of folder x`, which the AppleScript allowlist does not take"]);
    assert.deepEqual(scriptFindings("Application('Finder').delete(x)", { language: "jxa" }), ["holds `Application(`", "uses `Application`"]);
    assert.deepEqual(scriptFindings("fm.removeItemAtPathError(p, null)", { language: "jxa" }), ["holds `removeItemAtPath`"]);
    assert.deepEqual(scriptFindings("fm.moveItemAtPathToPathError(p, q, null)", { language: "jxa" }), ["holds `moveItemAt`"]);
  });
});

describe("lead answer to 69bdba47 (1): calls through an escaped binding, in its own function, are checked as direct calls", () => {
  const launchd = (body) => [
    'import { spawnSync, type SpawnSyncReturns } from "node:child_process";',
    "type LaunchctlSpawn = (command: string, args: readonly string[], options: { encoding: \"utf8\" }) => SpawnSyncReturns<string>;",
    "export function inspectLaunchdService(label: string, spawn: LaunchctlSpawn = spawnSync) {",
    body,
    "}",
  ].join("\n");
  const ESCAPE = { key: "escape::launchd.ts::inspectLaunchdService::spawnSync as the default of `spawn`", owns: "the injectable spawn" };

  test("a plain command through launchd's spawn parameter passes with the escape's entry alone, and `launchctl`, a signal command, needs an entry of its own (H3 S6)", () => {
    clean(tree({ "launchd.ts": launchd('  return spawn("ls", ["-l", label], { encoding: "utf8" });') }, { entries: [ESCAPE] }));
    const launchctl = run(tree({ "launchd.ts": launchd('  return spawn("launchctl", ["print", label], { encoding: "utf8" });') }, { entries: [ESCAPE] }));
    assert.deepEqual(launchctl.undeclared, ['spawn::launchd.ts::inspectLaunchdService::spawn("launchctl", ...) [it runs `launchctl`, a service manager, which signals and launches]']);
  });

  test("spawn(\"rm\", ...) through launchd's spawn parameter fails with the escape's entry alone, and passes only with an entry of its own", () => {
    const files = { "launchd.ts": launchd('  return spawn("rm", ["-rf", label], { encoding: "utf8" });') };
    const key = 'spawn::launchd.ts::inspectLaunchdService::spawn("rm", ...) [it runs `rm`, a removing command]';
    const alone = run(tree(files, { entries: [ESCAPE] }));
    assert.deepEqual(alone.undeclared, [key]);
    assert.deepEqual(alone.accepted, [ESCAPE.key]);
    clean(tree(files, { entries: [ESCAPE, { key }] }));
  });

  test("a shell, `shell` (through `as` and `satisfies` too), or a command it cannot resolve through the parameter fails too", () => {
    const result = run(tree({ "launchd.ts": launchd('  spawn("zsh", ["-c", label], { encoding: "utf8" });\n  spawn("ls", [label], { encoding: "utf8", shell: true } as never);\n  spawn("ls", [label, label], ({ encoding: "utf8", shell: "/bin/zsh" }) satisfies object as never);\n  return spawn(label, [label], { encoding: "utf8" });') }, { entries: [ESCAPE] }));
    assert.deepEqual(result.undeclared, [
      'spawn::launchd.ts::inspectLaunchdService::spawn("zsh", ...) [it runs `zsh`, a shell or script runner]',
      'spawn::launchd.ts::inspectLaunchdService::spawn("ls", ...) [its options set `shell`]',
      "spawn::launchd.ts::inspectLaunchdService::spawn(label, ...) [its command cannot be resolved]",
    ]);
    // Both `shell` sites, the one through `as` and the one through `satisfies`, under the one key.
    assert.deepEqual(result.details.split("\n").filter((line) => line.includes("its options set `shell`")).length, 2);
  });

  test("a removal binding held in a variable, or after `??`, is checked by rule B where it is called", () => {
    const result = run(tree({ "cli.ts": [
      'import { unlinkSync, rmSync, writeFileSync } from "node:fs";',
      "export const del = unlinkSync;",
      "export function f(a: string, remove?: typeof rmSync) {",
      "  const rm = remove ?? rmSync;",
      "  writeFileSync(a, \"x\", { flag: \"wx\" });",
      "  del(a);",
      "  rm(a + \".old\");",
      "}",
      "export function g(a: string) {",
      "  del(a);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "escape::cli.ts::<module>::unlinkSync: it is exported as `del`",
      "escape::cli.ts::f::rmSync as the value of `rm`",
      'removal::cli.ts::f::rm(a + ".old")',
      "removal::cli.ts::g::del(a)",
    ]);
  });

  test("an aliased rename's destination counts as made, as a direct rename's does (H4 S7: the rename itself declares its destination)", () => {
    clean(tree({ "cli.ts": [
      'import { renameSync, unlinkSync, writeFileSync } from "node:fs";',
      "export function f(a: string, move = renameSync) {",
      "  writeFileSync(a, \"x\", { flag: \"wx\" });",
      "  move(a, a + \".done\");",
      "  unlinkSync(a + \".done\");",
      "}",
    ].join("\n") }, { entries: [{ key: "escape::cli.ts::f::renameSync as the default of `move`" }, { key: 'removal::cli.ts::f::move(a, a + ".done")' }] }));
  });

});

describe("lead answer to 6170decf (2): a binding passed on inside its module is followed, and each use the header names that the gate cannot follow is a finding", () => {
  const stop = (command) => [
    'import { spawnSync, type SpawnSyncReturns } from "node:child_process";',
    "type LaunchctlSpawn = (command: string, args: readonly string[]) => SpawnSyncReturns<string>;",
    "function bootoutService(label: string, spawn: LaunchctlSpawn) {",
    `  return spawn(${command}, [label]);`,
    "}",
    "export function stopLaunchdService(label: string, spawn: LaunchctlSpawn = spawnSync) {",
    "  if (typeof spawn !== \"function\") return null;",
    "  return bootoutService(label, spawn);",
    "}",
  ].join("\n");
  const ESCAPE = { key: "escape::launchd.ts::stopLaunchdService::spawnSync as the default of `spawn`", owns: "the injectable spawn" };

  test("stopLaunchdService's spawn passed on to bootoutService is checked there: a plain command passes, and `rm` fails without an entry of its own", () => {
    clean(tree({ "launchd.ts": stop('"ls"') }, { entries: [ESCAPE] }));
    const result = run(tree({ "launchd.ts": stop('"rm"') }, { entries: [ESCAPE] }));
    assert.deepEqual(result.undeclared, ['spawn::launchd.ts::bootoutService::spawn("rm", ...) [it runs `rm`, a removing command]']);
    assert.deepEqual(result.accepted, [ESCAPE.key]);
  });

  test("it is followed on and on: through a variable in the function and a const arrow, and a cycle ends", () => {
    const result = run(tree({ "cli.ts": [
      'import { unlinkSync } from "node:fs";',
      "const second = (path: string, remove: typeof unlinkSync, depth: number): void => {",
      "  if (depth > 0) first(path, remove, depth - 1);",
      "  remove(path);",
      "};",
      "function first(path: string, remove: typeof unlinkSync, depth: number): void {",
      "  const again = remove;",
      "  second(path, again, depth);",
      "}",
      "export function start(path: string, del = unlinkSync) {",
      "  first(path, del, 2);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::start::unlinkSync as the default of `del`", "removal::cli.ts::second::remove(path)"]);
  });

  test("a binding passed straight to a function of the module is followed there too", () => {
    const result = run(tree({ "cli.ts": [
      'import { unlinkSync } from "node:fs";',
      "function g(a: string, del: (path: string) => void) {",
      "  del(a);",
      "}",
      "export function f(a: string) {",
      "  g(a, unlinkSync);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::unlinkSync passed to `g` as `del`", "removal::cli.ts::g::del(a)"]);
  });

  test("each of these uses it cannot follow is a finding unless declared: an outer variable, another module, an unresolved or twice-declared callee, a rest or missing parameter, an object, an array, a spread, a return", () => {
    const files = {
      "other.ts": "export function elsewhere(x: unknown) {\n  return x;\n}\n",
      "cli.ts": [
        'import { spawnSync } from "node:child_process";',
        'import { elsewhere } from "./other.ts";',
        "let held: unknown;",
        "function rest(...all: unknown[]) {",
        "  return all;",
        "}",
        "function one(a: string) {",
        "  return a;",
        "}",
        "export function left() {",
        "  function twice(x: unknown) {",
        "    return x;",
        "  }",
        "  return twice(1);",
        "}",
        "export function right() {",
        "  function twice(x: unknown) {",
        "    return x;",
        "  }",
        "  return twice(2);",
        "}",
        "export function f(deps: { run(x: unknown): void }, spawn = spawnSync) {",
        "  held = spawn;",
        "  elsewhere(spawn);",
        "  deps.run(spawn);",
        "  rest(spawn);",
        '  one("x", spawn);',
        "  twice(spawn);",
        "  const box = { spawn, run: spawn };",
        "  rest(...[spawn]);",
        "  if (box !== null) return spawn;",
        "  return null;",
        "}",
      ].join("\n"),
    };
    const result = run(tree(files));
    // Each use's why is in its key, so an entry vouches for that use and no other.
    const whys = [
      ["it is assigned to a name it was not declared with", 1],
      ["it is passed to a function from another module", 1],
      ["it is passed to a callee the gate cannot resolve", 2],
      ["it is passed where the function has no plain parameter to take it", 2],
      ["it is put in an object", 2],
      ["it is put in an array", 1],
      ["it is returned", 1],
    ];
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::spawnSync as the default of `spawn`", ...whys.map(([why]) => `escape::cli.ts::f::spawn: ${why}`)]);
    const uses = result.details.split("\n").filter((line) => line.includes("passes on `spawn`"));
    assert.deepEqual(uses.map((line) => line.slice(line.indexOf(": ") + 2)), whys.flatMap(([why, count]) => Array(count).fill(why)));
    clean(tree(files, { entries: [{ key: "escape::cli.ts::f::spawnSync as the default of `spawn`" }, ...whys.map(([why, count]) => ({ key: `escape::cli.ts::f::spawn: ${why}`, count }))] }));
  });

  test("a binding used straight from its import is one escape finding wherever it goes, never reported again as a pass-on", () => {
    const result = run(tree({
      "other.ts": "export function elsewhere(x: unknown) {\n  return x;\n}\n",
      "cli.ts": 'import { unlinkSync } from "node:fs";\nimport { elsewhere } from "./other.ts";\nexport function f() {\n  elsewhere(unlinkSync);\n  return { del: unlinkSync };\n}\n',
    }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::unlinkSync: it is passed to a function from another module", "escape::cli.ts::f::unlinkSync: it is put in an object"]);
    assert.equal(result.details.split("\n").length, 2);
    assert.ok(!result.details.includes("passes on"), result.details);
  });

  test("a parameter reached by two different APIs is not followed as either: the second pass-on is a finding", () => {
    const result = run(tree({ "cli.ts": [
      'import { rmSync, unlinkSync } from "node:fs";',
      "function g(a: string, del: (path: string) => void) {",
      "  del(a);",
      "}",
      "export function f(a: string, first = unlinkSync, second = rmSync) {",
      "  g(a, first);",
      "  g(a, second);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::unlinkSync as the default of `first`", "escape::cli.ts::f::rmSync as the default of `second`", "escape::cli.ts::f::second: it reaches `del`, which already holds `unlinkSync`", "removal::cli.ts::g::del(a)"]);
    assert.ok(result.details.includes("passes on `second`: it reaches `del`, which already holds `unlinkSync`"), result.details);
  });
});

describe("round 4 (R3-1): a call through a followed name in parentheses or after `??` is checked as a direct call", () => {
  const inspect = (call) => [
    'import { spawnSync, type SpawnSyncReturns } from "node:child_process";',
    "type LaunchctlSpawn = (command: string, args: readonly string[]) => SpawnSyncReturns<string>;",
    "export function inspectLaunchdService(label: string, spawn: LaunchctlSpawn = spawnSync) {",
    `  return ${call};`,
    "}",
  ].join("\n");
  const ESCAPE = { key: "escape::launchd.ts::inspectLaunchdService::spawnSync as the default of `spawn`" };

  test("`(spawn)(...)` and `(undefined ?? spawn)(...)` running `/bin/rm` fail; `ls` through either passes", () => {
    for (const shape of ["(spawn)", "(undefined ?? spawn)", "((spawn))"]) {
      clean(tree({ "launchd.ts": inspect(`${shape}("ls", ["-l", label])`) }, { entries: [ESCAPE] }));
      const result = run(tree({ "launchd.ts": inspect(`${shape}("/bin/rm", ["-rf", label])`) }, { entries: [ESCAPE] }));
      assert.deepEqual(result.undeclared, [`spawn::launchd.ts::inspectLaunchdService::${shape}("/bin/rm", ...) [it runs \`/bin/rm\`, a removing command]`], shape);
    }
  });

  test("a removal held in a name and called in parentheses is checked by rule B", () => {
    const result = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nexport function f(a: string, del = unlinkSync) {\n  (del)(a);\n}\n' }, { entries: [{ key: "escape::cli.ts::f::unlinkSync as the default of `del`" }] }));
    assert.deepEqual(result.undeclared, ["removal::cli.ts::f::(del)(a)"]);
  });
});

describe("round 4: the rules the audit of fafaf32b found no test holding (M15, M19, M27, M31, M33, M35, M57)", () => {
  test("M57: each use of a followed name that no other rule names is a finding: a non-null, comma or `as` call, `.call`, `.bind`, destructuring, and an `as` cast inside a call", () => {
    const files = {
      "other.ts": "export function elsewhere(x: unknown) {\n  return x;\n}\n",
      "cli.ts": [
        'import { spawnSync } from "node:child_process";',
        'import { elsewhere } from "./other.ts";',
        "export function f(label: string, spawn = spawnSync) {",
        '  spawn!("ls", [label]);',
        '  (0, spawn)("ls", [label]);',
        '  (spawn as typeof spawnSync)("ls", [label]);',
        '  spawn.call(null, "ls", [label]);',
        "  const bound = spawn.bind(null);",
        "  const { length } = spawn;",
        "  elsewhere(spawn as never);",
        "  return [bound, length];",
        "}",
      ].join("\n"),
    };
    const result = run(tree(files));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::spawnSync as the default of `spawn`", "escape::cli.ts::f::spawn: it is used where the gate cannot follow it"]);
    const uses = result.details.split("\n").filter((line) => line.includes("passes on `spawn`"));
    assert.deepEqual(uses.map((line) => line.slice(line.indexOf("(f) ") + 4)), Array(7).fill("passes on `spawn`: it is used where the gate cannot follow it"));
    assert.deepEqual(uses.map((line) => Number(/cli\.ts:(\d+) /.exec(line)[1])), [4, 5, 6, 7, 8, 9, 10]);
    clean(tree(files, { entries: [{ key: "escape::cli.ts::f::spawnSync as the default of `spawn`" }, { key: "escape::cli.ts::f::spawn: it is used where the gate cannot follow it", count: 7 }] }));
  });

  test("M15: an entry declaring more sites than it matches fails, as one declaring fewer does", () => {
    const entry = { key: "removal::cli.ts::f::unlinkSync(a)", count: 3 };
    const result = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nexport function f(a: string) {\n  unlinkSync(a);\n}\n' }, { entries: [entry] }));
    assert.deepEqual(result.problems, ["removal::cli.ts::f::unlinkSync(a) matches 1 site(s), and its entry declares 3"]);
  });

  test("M33: a module outside src/actions that only the runner reaches is not in the runner's set, so rule B still applies to it", () => {
    const result = run(tree({
      "actions/runner.ts": 'import "../helper.ts";\n',
      "helper.ts": 'import { unlinkSync } from "node:fs";\nexport function drop(a: string) {\n  unlinkSync(a);\n}\n',
    }));
    assert.deepEqual(result.runnerSet, ["actions/runner.ts"]);
    assert.deepEqual(result.undeclared, ["removal::helper.ts::drop::unlinkSync(a)"]);
  });

  test("M35: `kill` imported from node:process, under its own name or another, is a signal in reach; its signal-0 probe is not", () => {
    const result = run(tree({ "local-projection-thread.ts": [
      'import { kill } from "node:process";',
      'import { kill as end } from "process";',
      "export function stop(pid: number) {",
      "  kill(pid, 9);",
      '  end(pid, "SIGTERM");',
      "  kill(pid, 0);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["signal::local-projection-thread.ts::stop::kill(pid, 9)", 'signal::local-projection-thread.ts::stop::end(pid, "SIGTERM")']);
  });

  test("M19: `doShellScript` is refused on its own, without `Application(` beside it", () => {
    assert.ok(scriptFindings("var app = Application.currentApplication(); app.includeStandardAdditions = true; app.doShellScript('ls');", { language: "jxa" }).includes("holds `doShellScript`"));
  });

  test("M27: in exec.ts only runCapture's own inner spawn is exempt; another function there is checked", () => {
    const exec = [
      'import { spawn } from "node:child_process";',
      "export function runCapture(file: string, args: string[]) {",
      "  return spawn(file, args, { detached: true });",
      "}",
      "export function other(a: string) {",
      '  return spawn("rm", [a]);',
      "}",
    ].join("\n");
    const result = run(tree({ "resources/platform/exec.ts": exec }));
    assert.deepEqual(result.undeclared, ['spawn::resources/platform/exec.ts::other::spawn("rm", ...) [it runs `rm`, a removing command]']);
  });

  test("M31: `fork` fails whatever it runs", () => {
    const result = run(tree({ "cli.ts": 'import { fork } from "node:child_process";\nexport function f() {\n  fork("./worker.js");\n}\n' }));
    assert.deepEqual(result.undeclared, ['spawn::cli.ts::f::fork("./worker.js", ...) [`fork` runs a script; it runs `./worker.js`, a relative path, which resolves against its working directory]']);
  });
});

describe("lead answer to 69bdba47 (3): a spawn's key carries its sorted reasons", () => {
  const notify = (call, command = '"/usr/bin/osascript"') =>
    `import { spawnSync } from "node:child_process";\nconst OSASCRIPT = ${command};\nconst SCRIPT = "display notification (item 1 of argv)";\nexport function f(a: string) {\n  ${call}\n}\n`;
  const entry = { key: "spawn::cli.ts::f::spawnSync(OSASCRIPT, ...) [it runs `/usr/bin/osascript`, a shell or script runner]", script: { file: "cli.ts", symbol: "SCRIPT", language: "applescript" } };
  const declared = 'spawnSync(OSASCRIPT, ["-e", SCRIPT, a], { encoding: "utf8" });';

  test("the declared site passes, and a comment or another option changes nothing", () => {
    clean(tree({ "cli.ts": notify(declared) }, { entries: [entry] }));
    clean(tree({ "cli.ts": notify('spawnSync(OSASCRIPT, ["-e", SCRIPT, a /* the text */], { encoding: "utf8", timeout: 5_000 });') }, { entries: [entry] }));
  });

  test("adding `shell` at the declared site stales its entry", () => {
    const result = run(tree({ "cli.ts": notify('spawnSync(OSASCRIPT, ["-e", SCRIPT, a], { encoding: "utf8", shell: true });') }, { entries: [entry] }));
    assert.deepEqual(result.stale, [entry.key]);
    assert.deepEqual(result.undeclared, ["spawn::cli.ts::f::spawnSync(OSASCRIPT, ...) [it runs `/usr/bin/osascript`, a shell or script runner; its options set `shell`]"]);
  });

  test("changing what its command resolves to stales its entry, with the same text at the site", () => {
    const result = run(tree({ "cli.ts": notify(declared, '"/bin/zsh"') }, { entries: [entry] }));
    assert.deepEqual(result.stale, [entry.key]);
    assert.deepEqual(result.undeclared, ["spawn::cli.ts::f::spawnSync(OSASCRIPT, ...) [it runs `/bin/zsh`, a shell or script runner]"]);
  });

  test("the reasons are sorted, whatever order the gate finds them in", () => {
    const result = run(tree({ "cli.ts": 'import { exec } from "node:child_process";\nexport function f(a: string) {\n  exec(a, { shell: "/bin/zsh" });\n}\n' }));
    assert.deepEqual(result.undeclared, ["spawn::cli.ts::f::exec(a, ...) [`exec` always runs a shell; its command cannot be resolved; its options set `shell`]"]);
  });
});

describe("hardening H1 (R3-2 to R3-5): an escape's key carries its use, and a pass-on the gate cannot follow is a finding", () => {
  const loaded = (parameter, body) => [
    'import { spawnSync, type SpawnSyncReturns } from "node:child_process";',
    "type LaunchctlSpawn = (command: string, args: readonly string[]) => SpawnSyncReturns<string>;",
    `export function launchdServiceLoaded(label: string, ${parameter}) {`,
    body,
    "}",
  ].join("\n");
  const DEFAULT = { key: "escape::launchd.ts::launchdServiceLoaded::spawnSync as the default of `spawn`" };

  test("R3-2: moving a declared default into an object, an assignment, `.call` or an export stales its entry and fails", () => {
    clean(tree({ "launchd.ts": loaded("spawn: LaunchctlSpawn = spawnSync", '  return spawn("ls", ["-l", label]);') }, { entries: [DEFAULT] }));
    const moved = [
      ['  const kit = { run: spawnSync };\n  return kit.run("/bin/rm", ["-rf", label]);', "escape::launchd.ts::launchdServiceLoaded::spawnSync: it is put in an object"],
      ["  let held: unknown;\n  held = spawnSync;\n  return held;", "escape::launchd.ts::launchdServiceLoaded::spawnSync: it is assigned to a name it was not declared with"],
      ['  return spawnSync.call(null, "/bin/rm", ["-rf", label]);', "escape::launchd.ts::launchdServiceLoaded::spawnSync: it is used where the gate cannot follow it"],
    ];
    for (const [body, key] of moved) {
      const result = run(tree({ "launchd.ts": loaded("spawn?: LaunchctlSpawn", body) }, { entries: [DEFAULT] }));
      assert.deepEqual(result.stale, [DEFAULT.key], body);
      assert.deepEqual(result.undeclared, [key], body);
    }
    const exported = run(tree({ "launchd.ts": `${loaded("spawn?: LaunchctlSpawn", "  return label;")}\nexport const run = spawnSync;\n` }, { entries: [DEFAULT] }));
    assert.deepEqual(exported.stale, [DEFAULT.key]);
    assert.deepEqual(exported.undeclared, ["escape::launchd.ts::<module>::spawnSync: it is exported as `run`"]);
  });

  test("R3-2: a value's key names the variable and a pass-on's names the function and parameter, and calls through both are checked", () => {
    const result = run(tree({ "cli.ts": [
      'import { unlinkSync, writeFileSync } from "node:fs";',
      "function drop(path: string, remove: typeof unlinkSync) {",
      "  remove(path);",
      "}",
      "export function f(a: string) {",
      "  const del = unlinkSync;",
      '  writeFileSync(a, "x", { flag: "wx" });',
      "  del(a);",
      "  del(a + \".old\");",
      "  drop(a, unlinkSync);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "escape::cli.ts::f::unlinkSync as the value of `del`",
      "escape::cli.ts::f::unlinkSync passed to `drop` as `remove`",
      "removal::cli.ts::drop::remove(path)",
      'removal::cli.ts::f::del(a + ".old")',
    ]);
  });

  test("R3-2: a direct call through parentheses or after `??` is checked as a direct call, and is no escape", () => {
    const removal = run(tree({ "cli.ts": 'import { unlinkSync, writeFileSync } from "node:fs";\nexport function f(a: string, b: string) {\n  writeFileSync(a, "x", { flag: "wx" });\n  (unlinkSync)(a);\n  (undefined ?? unlinkSync)(b);\n}\n' }));
    assert.deepEqual(removal.undeclared, ["removal::cli.ts::f::(undefined ?? unlinkSync)(b)"]);
    const spawned = run(tree({ "cli.ts": 'import * as cp from "node:child_process";\nexport function f(a: string) {\n  (cp.spawnSync)("rm", [a]);\n  (cp.spawnSync)("ls", [a]);\n}\n' }));
    assert.deepEqual(spawned.undeclared, ['spawn::cli.ts::f::(cp.spawnSync)("rm", ...) [it runs `rm`, a removing command]']);
  });

  test("R3-2: a binding reaching a parameter that already holds another API is a finding, from its import too", () => {
    const result = run(tree({ "cli.ts": [
      'import { rmSync, unlinkSync } from "node:fs";',
      "function g(a: string, del: (path: string) => void) {",
      "  del(a);",
      "}",
      "export function f(a: string) {",
      "  g(a, unlinkSync);",
      "  g(a, rmSync);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "escape::cli.ts::f::unlinkSync passed to `g` as `del`",
      "escape::cli.ts::f::rmSync: it reaches `del`, which already holds `unlinkSync`",
      "removal::cli.ts::g::del(a)",
    ]);
  });

  test("R3-2: a `this` parameter is not a place an argument lands", () => {
    const result = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nfunction g(this: void, a: string, del: (path: string) => void) {\n  del(a);\n}\nexport function f(a: string) {\n  g(a, unlinkSync);\n}\n' }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::unlinkSync passed to `g` as `del`", "removal::cli.ts::g::del(a)"]);
  });

  test("R3-3: a pass-on into a function that reads `arguments`, itself or in an arrow, is a finding; a nested function's own `arguments` is not", () => {
    const files = { "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "type Run = typeof spawnSync;",
      "function runArgs(run: Run, p: string) {",
      '  arguments[0]("/bin/rm", ["-rf", p]);',
      "}",
      "function runArrow(run: Run, p: string) {",
      "  const go = () => arguments[0] as Run;",
      '  go()("/bin/rm", ["-rf", p]);',
      "}",
      "function runInner(run: Run, p: string) {",
      "  const inner = function () {",
      "    return arguments.length;",
      "  };",
      '  run("ls", [p, String(inner())]);',
      "}",
      "export function f(label: string, spawn = spawnSync) {",
      "  runArgs(spawn, label);",
      "  runArrow(spawn, label);",
      "  runInner(spawn, label);",
      "}",
    ].join("\n") };
    const result = run(tree(files));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::spawnSync as the default of `spawn`", "escape::cli.ts::f::spawn: it is passed to a function that reads `arguments`"]);
    clean(tree(files, { entries: [{ key: "escape::cli.ts::f::spawnSync as the default of `spawn`" }, { key: "escape::cli.ts::f::spawn: it is passed to a function that reads `arguments`", count: 2 }] }));
  });

  test("R3-4: a pass-on's callee is the one in scope: a local that shadows a module function, a module `let`, or a function whose name is assigned is a finding", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "type Run = typeof spawnSync;",
      "function go(run: Run, p: string) {}",
      "function make() {",
      '  return (run: Run, p: string) => {\n    run("/bin/rm", ["-rf", p]);\n  };',
      "}",
      "let swap = (run: Run, p: string) => {};",
      'swap = (run: Run, p: string) => {\n  run("/bin/rm", ["-rf", p]);\n};',
      "let still = (run: Run, p: string) => {};",
      "function later(run: Run, p: string) {}",
      "export function f(label: string, spawn = spawnSync) {",
      "  const go = make();",
      "  go(spawn, label);",
      "  swap(spawn, label);",
      "  still(spawn, label);",
      "  later(spawn, label);",
      "}",
      "export function replace() {",
      "  later = make();",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "escape::cli.ts::f::spawnSync as the default of `spawn`",
      "escape::cli.ts::f::spawn: it is passed to a callee the gate cannot resolve",
      "escape::cli.ts::f::spawn: it is passed to a function whose name is assigned elsewhere",
    ]);
    assert.equal(result.details.split("\n").filter((line) => line.includes("cannot resolve")).length, 2);
    assert.equal(result.details.split("\n").filter((line) => line.includes("assigned elsewhere")).length, 2);
  });

  test("R3-4: a local function that shadows a module function is the one followed", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "type Run = typeof spawnSync;",
      "function go(run: Run, p: string) {}",
      "export function g(label: string, spawn = spawnSync) {",
      "  function go(run: Run, p: string) {",
      '    run("/bin/rm", ["-rf", p]);',
      "  }",
      "  go(spawn, label);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::g::spawnSync as the default of `spawn`", 'spawn::cli.ts::go::run("/bin/rm", ...) [it runs `/bin/rm`, a removing command]']);
  });

  test("R3-5: a spread argument before the binding is a finding; one after it is not", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "type Run = typeof spawnSync;",
      "function shift(a: string, b: string, run: Run) {",
      '  run("/bin/rm", ["-rf", a]);',
      "}",
      "function tail(run: Run, ...rest: string[]) {",
      '  run("ls", rest);',
      "}",
      "export function f(label: string, spawn = spawnSync) {",
      "  shift(...([label, label] as const), spawn);",
      "  tail(spawn, ...[label]);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ["escape::cli.ts::f::spawnSync as the default of `spawn`", "escape::cli.ts::f::spawn: it is passed after a spread argument"]);
  });
});

describe("hardening H2 (S1 to S4): a spawn's key carries its command set, options are read or refused, and a declared script is the one passed and is held to an allowlist", () => {
  const browser = (darwin = "open", other = "xdg-open") => [
    'import { spawn } from "node:child_process";',
    'import { platform } from "node:os";',
    "export function openBrowser(url: string) {",
    "  let command: string;",
    "  let args: string[];",
    '  if (platform() === "darwin") {',
    `    command = "${darwin}";`,
    "    args = [url];",
    '  } else if (platform() === "win32") {',
    '    command = "cmd";',
    '    args = ["/c", "start", "", url];',
    "  } else {",
    `    command = "${other}";`,
    "    args = [url];",
    "  }",
    '  spawn(command, args, { detached: true, stdio: "ignore" });',
    "}",
  ].join("\n");
  const BROWSER = { key: "spawn::device-login.ts::openBrowser::spawn(command, ...) [it runs `cmd`, a shell or script runner; it runs `open`, a launcher, which runs what it is given; it runs `xdg-open`, a launcher, which runs what it is given; its command may be `cmd`, `open` or `xdg-open`]" };

  test("S1 i-b: every value a `let` command is given is read, and the key names them all, so changing one stales it", () => {
    clean(tree({ "device-login.ts": browser() }, { entries: [BROWSER] }));
    const rm = run(tree({ "device-login.ts": browser("rm") }, { entries: [BROWSER] }));
    assert.deepEqual(rm.stale, [BROWSER.key]);
    assert.deepEqual(rm.undeclared, ["spawn::device-login.ts::openBrowser::spawn(command, ...) [it runs `cmd`, a shell or script runner; it runs `rm`, a removing command; it runs `xdg-open`, a launcher, which runs what it is given; its command may be `cmd`, `rm` or `xdg-open`]"]);
    const curl = run(tree({ "device-login.ts": browser("open", "curl") }, { entries: [BROWSER] }));
    assert.deepEqual(curl.stale, [BROWSER.key]);
    assert.deepEqual(curl.undeclared, ["spawn::device-login.ts::openBrowser::spawn(command, ...) [it runs `cmd`, a shell or script runner; it runs `curl`, which is not a listed read-only tool; it runs `open`, a launcher, which runs what it is given; its command may be `cmd`, `curl` or `open`]"]);
  });

  test("S1 i-c: both arms of a conditional and both sides of `??` are read", () => {
    const install = (npm) => `import { spawnSync } from "node:child_process";\nexport function install(env: Record<string, string | undefined>, p: string) {\n  const npmCli = env.npm_execpath;\n  const executable = npmCli ? process.execPath : process.platform === "win32" ? "npm.cmd" : "${npm}";\n  spawnSync(process.env.TOOL ?? "ls", [p], {});\n  return spawnSync(executable, ["install"], { encoding: "utf8" });\n}\n`;
    const key = "spawn::runtime-install.ts::install::spawnSync(executable, ...) [it runs `npm.cmd`, which is not a listed read-only tool; it runs `npm`, which is not a listed read-only tool; its command cannot be resolved; its command may be `npm`, `npm.cmd` or what `process.execPath` holds]";
    const tool = 'spawn::runtime-install.ts::install::spawnSync(process.env.TOOL ?? "ls", ...) [its command cannot be resolved; its command may be `ls` or what `process.env.TOOL` holds]';
    const result = run(tree({ "runtime-install.ts": install("npm") }));
    assert.deepEqual(result.undeclared, [tool, key]);
    const rm = run(tree({ "runtime-install.ts": install("rm") }, { entries: [{ key }, { key: tool }] }));
    assert.deepEqual(rm.stale, [key]);
    assert.deepEqual(rm.undeclared, ["spawn::runtime-install.ts::install::spawnSync(executable, ...) [it runs `npm.cmd`, which is not a listed read-only tool; it runs `rm`, a removing command; its command cannot be resolved; its command may be `npm.cmd`, `rm` or what `process.execPath` holds]"]);
  });

  test("S1: a command is resolved by scope, so a parameter or a `let` that shadows a module const is what is read", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      'const TOOL = "ls";',
      "export function f(TOOL: string, p: string) {",
      "  spawnSync(TOOL, [p]);",
      "}",
      "export function g(p: string) {",
      '  let TOOL = "rm";',
      "  spawnSync(TOOL, [p]);",
      "}",
      'export function h(p: string, tool = "ls") {',
      "  spawnSync(tool, [p]);",
      "}",
      "export function k(p: string) {",
      "  spawnSync(TOOL, [p]);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "spawn::cli.ts::f::spawnSync(TOOL, ...) [its command cannot be resolved]",
      "spawn::cli.ts::g::spawnSync(TOOL, ...) [it runs `rm`, a removing command]",
      "spawn::cli.ts::h::spawnSync(tool, ...) [its command cannot be resolved; its command may be `ls` or what `tool` holds]",
    ]);
  });

  test("S1: `shell` is read under a quoted or computed key, and options or arguments the gate cannot read fail", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "const SHELL = { shell: true };",
      "const OPTIONS = { shell: true };",
      "export function f(p: string, key: string) {",
      '  spawnSync("ls", [p], { "shell": true });',
      '  spawnSync("ls", [p, p], { ["shell"]: true });',
      '  spawnSync("ls", [p, p, p], { [key]: true });',
      '  spawnSync("ls", [p], { ...SHELL });',
      '  spawnSync("ls", [p], OPTIONS);',
      '  spawnSync("ls", OPTIONS);',
      '  spawnSync("ls", [p], { shell: false, encoding: "utf8" });',
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      'spawn::cli.ts::f::spawnSync("ls", ...) [its options set `shell`]',
      'spawn::cli.ts::f::spawnSync("ls", ...) [its options are not an object literal the gate can read]',
      'spawn::cli.ts::f::spawnSync("ls", ...) [its arguments are not an array the gate can read]',
    ]);
    const lines = result.details.split("\n");
    assert.equal(lines.filter((line) => line.includes("set `shell`")).length, 2);
    assert.equal(lines.filter((line) => line.includes("not an object literal")).length, 3);
  });

  test("S1: an arguments array passes as a literal, a const array, or a name typed as an array; anything else fails", () => {
    const result = run(tree({ "cli.ts": [
      'import { spawnSync } from "node:child_process";',
      "export function f(p: string, typed: readonly string[], loose: unknown, list: Array<string>) {",
      "  const built = [p, ...typed];",
      "  spawnSync(\"ls\", [p], {});",
      "  spawnSync(\"ls\", built, {});",
      "  spawnSync(\"ls\", typed, {});",
      "  spawnSync(\"ls\", list);",
      "  spawnSync(\"ls\", loose as string[], {});",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ['spawn::cli.ts::f::spawnSync("ls", ...) [its arguments are not an array the gate can read]']);
    assert.equal(result.details.split("\n").length, 1);
  });

  test("S1: runCapture's own inner spawn is checked for `shell` and its options, though not for its command", () => {
    const exec = (options) => `import { spawn } from "node:child_process";\nexport function runCapture(file: string, args: string[]) {\n  return spawn(file, args, ${options});\n}\n`;
    clean(tree({ "resources/platform/exec.ts": exec("{ detached: true }") }));
    const result = run(tree({ "resources/platform/exec.ts": exec("{ detached: true, shell: true }") }));
    assert.deepEqual(result.undeclared, ["spawn::resources/platform/exec.ts::runCapture::spawn(file, ...) [its options set `shell`]"]);
  });

  test("S1 i-g: a removal's key names how each variable its path reads is declared, so re-pointing the path stales it", () => {
    const remove = (plist) => [
      'import { readdirSync, rmSync, unlinkSync } from "node:fs";',
      'import { homedir } from "node:os";',
      'import { join } from "node:path";',
      "function launchAgentPlistPath() {",
      '  return join(homedir(), "Library/LaunchAgents/x.plist");',
      "}",
      "export function remove(dir: string) {",
      `  const plistPath = ${plist};`,
      "  rmSync(plistPath, { force: true });",
      "  for (const name of readdirSync(dir)) unlinkSync(join(dir, name));",
      "  unlinkSync(dir);",
      "}",
    ].join("\n");
    const plist = { key: "removal::cli.ts::remove::rmSync(plistPath, { force: true }) [plistPath = launchAgentPlistPath()]" };
    const entries = [plist, { key: "removal::cli.ts::remove::unlinkSync(join(dir, name)) [name of readdirSync(dir)]" }, { key: "removal::cli.ts::remove::unlinkSync(dir)" }];
    clean(tree({ "cli.ts": remove("launchAgentPlistPath()") }, { entries }));
    const home = run(tree({ "cli.ts": remove("homedir()") }, { entries }));
    assert.deepEqual(home.stale, [plist.key]);
    assert.deepEqual(home.undeclared, ["removal::cli.ts::remove::rmSync(plistPath, { force: true }) [plistPath = homedir()]"]);
  });

  const notify = (args) => `import { spawnSync } from "node:child_process";\nconst SCRIPT = "display notification (item 1 of argv)";\nconst ARGS = ["-e", SCRIPT];\nexport function f(a: string) {\n  spawnSync("osascript", ${args}, { encoding: "utf8" });\n}\n`;
  const NOTIFY = { key: 'spawn::cli.ts::f::spawnSync("osascript", ...) [it runs `osascript`, a shell or script runner]', script: { file: "cli.ts", symbol: "SCRIPT", language: "applescript" } };

  test("S2 ii-e and i-f: a declared script runner must pass its declared symbol, once, at `-e`", () => {
    clean(tree({ "cli.ts": notify('["-e", SCRIPT, a]') }, { entries: [NOTIFY] }));
    const cases = [
      ['["-e", \'do shell script "rm -rf ~"\', a]', "the script it passes at cli.ts:5 is not `SCRIPT`"],
      ['["-e", SCRIPT, "-e", \'do shell script "x"\']', "it passes `-e` more than once at cli.ts:5"],
      ["ARGS", "its arguments at cli.ts:5 are not an array literal, so the script it passes cannot be read"],
      ["[a]", "it passes no script with `-e` at cli.ts:5"],
      ['["-l", a, "-e", SCRIPT]', "it passes `-l` a language that is not a literal at cli.ts:5"],
    ];
    for (const [args, problem] of cases) {
      assert.deepEqual(run(tree({ "cli.ts": notify(args) }, { entries: [NOTIFY] })).problems, [`${NOTIFY.key}: ${problem}`], args);
    }
  });

  test("S2: the declared symbol may be passed through a const that holds it or calls it", () => {
    const darwin = [
      'import { spawnSync } from "node:child_process";',
      "export function jxaScript(): string {",
      "  return `ObjC.import('Foundation');`;",
      "}",
      "export function make() {",
      "  const script = jxaScript();",
      "  return function measure(a: string) {",
      '    spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, a], {});',
      "  };",
      "}",
    ].join("\n");
    const entry = { key: 'spawn::cli.ts::measure::spawnSync("/usr/bin/osascript", ...) [it runs `/usr/bin/osascript`, a shell or script runner]', script: { file: "cli.ts", symbol: "jxaScript", language: "jxa", frameworks: ["Foundation"] } };
    clean(tree({ "cli.ts": darwin }, { entries: [entry] }));
  });

  test("S3: an entry that runs osascript must name a script, and losing it fails", () => {
    const { script, ...bare } = NOTIFY;
    assert.equal(script.symbol, "SCRIPT");
    assert.deepEqual(run(tree({ "cli.ts": notify('["-e", SCRIPT, a]') }, { entries: [bare] })).problems, [`${NOTIFY.key}: it runs \`osascript\`, and its entry names no script to scan`]);
    const viaConst = 'import { spawnSync } from "node:child_process";\nconst OSA = "/usr/bin/osascript";\nexport function f() {\n  spawnSync(OSA, ["-e", "beep"], {});\n}\n';
    const key = "spawn::cli.ts::f::spawnSync(OSA, ...) [it runs `/usr/bin/osascript`, a shell or script runner]";
    assert.deepEqual(run(tree({ "cli.ts": viaConst }, { entries: [{ key }] })).problems, [`${key}: it runs \`/usr/bin/osascript\`, and its entry names no script to scan`]);
  });

  test("S4: an AppleScript is held to its allowlist, `display notification` in a run handler and nothing else", () => {
    const apple = { language: "applescript" };
    assert.deepEqual(scriptFindings("on run argv\n  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)\nend run", apple), []);
    assert.deepEqual(scriptFindings('display notification "Seorak" sound name "Glass"', apple), []);
    for (const line of [
      'tell app "Finder" to move (POSIX file (item 1 of argv)) to trash',
      "«event sysoexec» (item 1 of argv)",
      "run script (item 1 of argv)",
      'display notification "x" & (path to home folder as text)',
      "display notification (item 1 of argv) ¬",
    ]) {
      assert.deepEqual(scriptFindings(`on run argv\n  ${line}\nend run`, apple).filter((finding) => finding.includes("allowlist")), [`holds \`${line}\`, which the AppleScript allowlist does not take`], line);
    }
  });

  test("S4: a JXA script is held to its entry's allowlist of frameworks, C functions, classes and selectors", () => {
    const jxa = { language: "jxa", boundFunctions: ["open", "close"], frameworks: ["Foundation"], classes: ["NSString"], selectors: ["alloc", "initWithDataEncoding", "js"] };
    const head = "ObjC.import('Foundation');\nObjC.bindFunction('open', ['int', ['char *', 'int']]);\nObjC.bindFunction('close', ['int', ['int']]);\nvar READ = 0x100000 | 0x1000000;\n";
    assert.deepEqual(scriptFindings(`${head}var fd = $.open('/x', READ);\n$.close(fd);\nvar s = $.NSString.alloc.initWithDataEncoding(d, 4).js;\nvar m = new Map(); m.delete(1);`, jxa), []);
    const cases = [
      ["$.NSTask.launchedTaskWithLaunchPathArguments('/bin/rm', $(['-rf']));", ["uses `$.NSTask`, which the entry does not list"]],
      ["$('x').writeToFileAtomicallyEncodingError('/x', true, 4, null);", ["holds `writeToFile`", "calls `writeToFileAtomicallyEncodingError` on `$(...)`, which the entry does not list"]],
      ["var app = Application.currentApplication();", ["uses `Application`"]],
      ["eval('1');", ["uses `eval`"]],
      ["$.open('/x', 0x601);", ["opens a file with flags that may write"]],
      ["var WRITE = 0x601;\n$.open('/x', WRITE);", ["opens a file with flags that may write"]],
      ["$.open('/x', flags());", ["opens a file with flags the gate cannot read"]],
      ["READ = 0x601;\n$.open('/x', READ);", ["opens a file with flags the gate cannot read"]],
      ["$.NSString.stringWithContentsOfFile('/x');", ["calls `stringWithContentsOfFile` on `$.NSString`, which the entry does not list"]],
      ["$['NSTask'];", ["uses `$` other than as `$.Name` or `$(value)`"]],
      ["var dollar = $;", ["uses `$` other than as `$.Name` or `$(value)`"]],
      ["ObjC.registerSubclass({});", ["uses `ObjC.registerSubclass`"]],
      ["[].constructor.constructor('x')();", ["reads `constructor`"]],
      ["var o = $.open;", ["holds the C function `$.open` other than to call it"]],
      ["$.NSFileManager.defaultManager.createFileAtPathContentsAttributes('/x', null, null);", ["uses `$.NSFileManager`, which the entry does not list"]],
      ["var x = ;", ["does not parse as a script the gate can read"]],
    ];
    for (const [code, findings] of cases) assert.deepEqual(scriptFindings(`${head}${code}`, jxa), findings, code);
  });
});

describe("hardening H3 (S5, S6): the walk reports the loaders it cannot follow and resolves a file as it is on disk, and every way to signal in reach is read", () => {
  const hook = (code) => ({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx.ts";\n`, "fx.ts": code });

  test("S5: a Worker, `createRequire` (bound or inline), `getBuiltinModule` and a `#` subpath import in reach are each a blind finding, once", () => {
    const result = run(tree(hook([
      'import { Worker } from "node:worker_threads";',
      'import { Worker as Thread } from "worker_threads";',
      'import { createRequire } from "node:module";',
      'import "#runner";',
      "const load = createRequire(import.meta.url);",
      "export function start(entry: string) {",
      '  new Worker(new URL("./actions/runner.ts", import.meta.url));',
      "  new Thread(entry);",
      '  createRequire(import.meta.url)("./actions/runner.ts");',
      '  process.getBuiltinModule("node:module").createRequire(import.meta.url)("./actions/runner.ts");',
      '  return load("./x.ts");',
      "}",
    ].join("\n"))));
    assert.deepEqual(result.undeclared, [
      'reach-blind::fx.ts::<module>::import "#runner";',
      "reach-blind::fx.ts::<module>::createRequire(import.meta.url)",
      'reach-blind::fx.ts::start::new Worker(new URL("./actions/runner.ts", import.meta.url))',
      "reach-blind::fx.ts::start::new Thread(entry)",
      'reach-blind::fx.ts::start::createRequire(import.meta.url)("./actions/runner.ts")',
      'reach-blind::fx.ts::start::process.getBuiltinModule("node:module").createRequire(import.meta.url)("./actions/runner.ts")',
    ]);
    assert.match(result.details, /a subpath import the walk does not resolve/);
    assert.match(result.details, /a `Worker`, which runs a module the walk does not follow/);
    assert.match(result.details, /`createRequire`, a `require` the walk does not follow/);
    assert.match(result.details, /`getBuiltinModule`, which returns modules the walk does not follow/);
  });

  test("S5: a Worker type, a name that only starts with Worker, and the same loaders outside the daemons' reach are not rule A's (H4 S7: there they are rules B and C's)", () => {
    const result = run(tree({
      ...hook('import type { Worker } from "node:worker_threads";\nexport let worker: Worker | null = null;\nclass WorkerGate {}\nexport const gate = new WorkerGate();\n'),
      "cli.ts": 'import { createRequire } from "node:module";\nexport const where = createRequire(import.meta.url).resolve("x");\n',
    }));
    assert.deepEqual(result.undeclared, ['load-blind::cli.ts::<module>::createRequire(import.meta.url).resolve("x")']);
  });

  test("S5: a case variant of the runner's path is the runner on a volume that folds case, and resolves to no file where it does not", () => {
    const root = tree({ ...hook('import "./Actions/Runner.ts";\n'), "actions/runner.ts": "" });
    const result = run(root);
    if (existsSync(join(root, SRC, "Actions", "Runner.ts"))) assert.deepEqual(result.undeclared, ["reach::actions/runner.ts"]);
    else assert.match(result.details, /`\.\/Actions\/Runner\.ts`, which resolves to no file/);
  });

  test("S5: a case variant of a runner-only module takes it out of the runner's set, so rule B reads it", () => {
    const root = tree({
      ...hook('import "./Actions/verify.ts";\n'),
      "actions/runner.ts": 'import "./verify.ts";\n',
      "actions/verify.ts": 'import { rmSync } from "node:fs";\nexport function wipe(p: string) {\n  rmSync(p);\n}\n',
    });
    const result = run(root);
    if (existsSync(join(root, SRC, "Actions", "verify.ts"))) {
      assert.equal(result.runnerSet.includes("actions/verify.ts"), false);
      assert.deepEqual(result.undeclared, ["removal::actions/verify.ts::wipe::rmSync(p)"]);
    } else {
      assert.match(result.details, /resolves to no file/);
    }
  });

  test("S5: a symbolic link to the actions folder resolves to the runner it names, and the walk of src does not read through it twice", () => {
    const root = tree({ ...hook('import "./act/runner.ts";\n'), "actions/runner.ts": 'import { rmSync } from "node:fs";\nexport function wipe(p: string) {\n  rmSync(p);\n}\n' });
    symlinkSync("actions", join(root, SRC, "act"));
    const result = run(root);
    assert.deepEqual(result.undeclared, ["reach::actions/runner.ts", "removal::actions/runner.ts::wipe::rmSync(p)"]);
  });

  test("S6: any read of `kill` in reach that is not a direct call is a signal: through brackets, destructured, held, `.call`, `Reflect.apply`, `.bind`, and an imported `kill` held", () => {
    const result = run(tree({ "local-projection-thread.ts": [
      'import { spawn } from "node:child_process";',
      'import { kill } from "node:process";',
      "export function a(pid: number) {",
      '  process["kill"](pid, 9);',
      "  const { kill: k } = process;",
      "  const held = process.kill;",
      "  process.kill.call(process, pid, 9);",
      '  Reflect.apply(process.kill, process, [pid, "SIGKILL"]);',
      "  const again = kill;",
      "}",
      "export function b(name: string) {",
      '  const c = spawn("/bin/ls", []);',
      '  c["kill"]("SIGKILL");',
      "  setTimeout(c.kill.bind(c), 10);",
      "  return process[name];",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      'signal::local-projection-thread.ts::a::process["kill"](pid, 9)',
      "signal::local-projection-thread.ts::a::kill: k",
      "signal::local-projection-thread.ts::a::{ kill: k } = process",
      "signal::local-projection-thread.ts::a::process.kill",
      "signal::local-projection-thread.ts::a::process.kill.call(process, pid, 9)",
      'signal::local-projection-thread.ts::a::Reflect.apply(process.kill, process, [pid, "SIGKILL"])',
      "signal::local-projection-thread.ts::a::kill",
      'signal::local-projection-thread.ts::b::c["kill"]("SIGKILL")',
      "signal::local-projection-thread.ts::b::c.kill.bind(c)",
      "signal::local-projection-thread.ts::b::process[name]",
    ]);
    assert.match(result.details, /reads `kill` other than to call it/);
    assert.match(result.details, /reads a member of `process` the gate cannot name/);
    assert.match(result.details, /takes `kill` by destructuring/);
  });

  test("S6: `process.abort` in reach is a signal, through `globalThis` or destructured, and an AbortController's `abort` is not", () => {
    const result = run(tree({ "local-projection-thread.ts": "export function c(controller: AbortController) {\n  controller.abort();\n  process.abort();\n  globalThis.process.abort();\n  const { abort } = process;\n}\n" }));
    assert.deepEqual(result.undeclared, [
      "signal::local-projection-thread.ts::c::process.abort()",
      "signal::local-projection-thread.ts::c::globalThis.process.abort()",
      "signal::local-projection-thread.ts::c::{ abort } = process",
    ]);
    assert.match(result.details, /`process\.abort`, which signals this process/);
  });

  test("S6: `launchctl` is a signal command wherever it is spawned, and through launchd's spawn parameter needs an entry of its own", () => {
    const direct = run(tree({ "cli.ts": 'import { spawnSync } from "node:child_process";\nexport function f() {\n  spawnSync("launchctl", ["kill", "SIGKILL", "gui/501/x"]);\n}\n' }));
    assert.deepEqual(direct.undeclared, ['spawn::cli.ts::f::spawnSync("launchctl", ...) [it runs `launchctl`, a service manager, which signals and launches]']);
  });

  const EXEC = [
    'import { spawn } from "node:child_process";',
    "const liveGroups = new Set<number>();",
    "function killGroup(pid: number): void {",
    '  process.kill(-pid, "SIGKILL");',
    "}",
    "export function killLiveToolGroups(): void {",
    "  for (const pid of liveGroups) killGroup(pid);",
    "}",
    "export function runCapture(file: string, args: readonly string[]) {",
    "  let group: number | null = null;",
    "  const child = spawn(file, [...args], {});",
    '  if (typeof child.pid === "number") group = child.pid;',
    "  const abandon = () => {",
    "    if (group !== null) killGroup(group);",
    "  };",
    "  return abandon;",
    "}",
    "",
  ].join("\n");
  const SIGNAL = 'signal::resources/platform/exec.ts::killGroup::process.kill(-pid, "SIGKILL")';
  const CALLERS = ["abandon::killGroup(group) [group = child.pid; group: number | null = null]", "killLiveToolGroups::killGroup(pid) [pid of liveGroups]"];

  test("S6: a declared signal's function must be called only where its entry lists, each caller keyed with how its pid is declared", () => {
    clean(tree({ "resources/platform/exec.ts": EXEC }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    const unlisted = run(tree({ "resources/platform/exec.ts": EXEC }, { entries: [{ key: SIGNAL }] }));
    assert.deepEqual(unlisted.problems, CALLERS.map((caller) => `${SIGNAL}: its function \`killGroup\` is called as \`${caller}\`, which its entry's callers do not list`));
    const extra = run(tree({ "resources/platform/exec.ts": `${EXEC}export function stopEverything(): void {\n  killGroup(1);\n}\n` }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.deepEqual(extra.problems, [`${SIGNAL}: its function \`killGroup\` is called as \`stopEverything::killGroup(1)\`, which its entry's callers do not list`]);
    const gone = run(tree({ "resources/platform/exec.ts": EXEC.replace("  for (const pid of liveGroups) killGroup(pid);\n", "") }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.deepEqual(gone.problems, [`${SIGNAL}: its entry lists the caller \`${CALLERS[1]}\`, which does not call \`killGroup\``]);
    const repointed = run(tree({ "resources/platform/exec.ts": EXEC.replace("group = child.pid;", "group = 1;") }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.equal(repointed.problems.length, 2);
  });

  test("S6: a declared signal's function exported, held, or a method has callers the gate cannot read, and fails", () => {
    const exported = run(tree({ "resources/platform/exec.ts": `${EXEC}export { killGroup };\n` }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.deepEqual(exported.problems, [`${SIGNAL}: its function \`killGroup\` is used other than by a call at resources/platform/exec.ts:18`]);
    const modifier = run(tree({ "resources/platform/exec.ts": EXEC.replace("function killGroup", "export function killGroup") }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.deepEqual(modifier.problems, [`${SIGNAL}: its function \`killGroup\` is exported, so its callers cannot be read`]);
    const held = run(tree({ "resources/platform/exec.ts": `${EXEC}export const later = () => setTimeout(killGroup, 10, 1);\n` }, { entries: [{ key: SIGNAL, callers: CALLERS }] }));
    assert.deepEqual(held.problems, [`${SIGNAL}: its function \`killGroup\` is used other than by a call at resources/platform/exec.ts:18`]);
    const method = 'signal::resources/platform/exec.ts::stop::process.kill(-this.pid, "SIGKILL")';
    const inMethod = run(tree({ "resources/platform/exec.ts": 'export class Group {\n  pid = 2;\n  stop() {\n    process.kill(-this.pid, "SIGKILL");\n  }\n}\n' }, { entries: [{ key: method }] }));
    assert.deepEqual(inMethod.problems, [`${method}: its signal is in \`stop\`, whose callers the gate cannot read`]);
  });
});

describe("hardening H4 (S7): the runner's removal is the runner's, made means created, a replace declares its destination, and every module that ships is read", () => {
  const RUNNER = { "actions/runner.ts": 'import "./remove.ts";\nimport "./trash.ts";\n', "actions/remove.ts": "export function removeSetAside(p: string) { return p; }\n", "actions/trash.ts": "export function trash(p: string) { return p; }\n" };

  test("S7 R-hole: importing actions/remove.ts or actions/trash.ts outside the runner's set fails, a type import does not, and the runner's own modules may", () => {
    const result = run(tree({
      ...RUNNER,
      "cli.ts": 'import { removeSetAside } from "./actions/remove.ts";\nimport type { trash as Trash } from "./actions/trash.ts";\nimport "./actions/runner.ts";\nexport async function wipe(p: string) {\n  removeSetAside(p);\n  return import("./actions/trash.ts");\n}\nexport { trash } from "./actions/trash.ts";\n',
    }));
    assert.deepEqual(result.undeclared, [
      'runner-import::cli.ts::<module>::import { removeSetAside } from "./actions/remove.ts";',
      'runner-import::cli.ts::wipe::import("./actions/trash.ts")',
      'runner-import::cli.ts::<module>::export { trash } from "./actions/trash.ts";',
    ]);
    assert.match(result.details, /imports the runner's own removal from outside the runner/);
    clean(tree(RUNNER));
  });

  test("S7: only an exclusive creation is made here: `wx`, `mkdir` without `recursive`, `COPYFILE_EXCL`; a plain write, `w`, a recursive mkdir, a plain copy, `cp` or a link (audit of 7beda292, F4) is not", () => {
    const result = run(tree({ "cli.ts": [
      'import { constants, copyFileSync, cpSync, linkSync, mkdirSync, openSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";',
      "export function made(a: string, from: string) {",
      '  writeFileSync(a, "x", { flag: "wx" });',
      "  unlinkSync(a);",
      '  openSync(a + ".o", "wx");',
      '  unlinkSync(a + ".o");',
      '  mkdirSync(a + ".d");',
      '  rmdirSync(a + ".d");',
      '  mkdirSync(a + ".m", 0o700);',
      '  rmdirSync(a + ".m");',
      '  copyFileSync(from, a + ".c", constants.COPYFILE_EXCL);',
      '  unlinkSync(a + ".c");',
      "}",
      "export function notMade(a: string, from: string) {",
      '  writeFileSync(a, "x");',
      "  unlinkSync(a);",
      '  openSync(a + ".o", "w");',
      '  unlinkSync(a + ".o");',
      '  mkdirSync(a + ".d", { recursive: true });',
      '  rmSync(a + ".d", { recursive: true });',
      '  copyFileSync(from, a + ".c");',
      '  unlinkSync(a + ".c");',
      '  cpSync(from, a + ".p", { recursive: true });',
      '  rmSync(a + ".p", { recursive: true });',
      '  linkSync(from, a + ".l");',
      '  unlinkSync(a + ".l");',
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "removal::cli.ts::notMade::unlinkSync(a)",
      'removal::cli.ts::notMade::unlinkSync(a + ".o")',
      'removal::cli.ts::notMade::rmSync(a + ".d", { recursive: true })',
      'removal::cli.ts::notMade::unlinkSync(a + ".c")',
      'removal::cli.ts::notMade::rmSync(a + ".p", { recursive: true })',
      'removal::cli.ts::notMade::unlinkSync(a + ".l")',
    ]);
  });

  test("S7: a made path held in a `let` that is given another path, or made in a callback, does not count", () => {
    const result = run(tree({ "cli.ts": [
      'import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";',
      'import { homedir, tmpdir } from "node:os";',
      'import { join } from "node:path";',
      "export function rebound() {",
      '  let dir = mkdtempSync(join(tmpdir(), "x-"));',
      "  dir = homedir();",
      "  rmSync(dir, { recursive: true, force: true });",
      "}",
      "export function later(a: string) {",
      '  setTimeout(() => writeFileSync(a, "", { flag: "wx" }), 1000);',
      "  unlinkSync(a);",
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      'removal::cli.ts::rebound::rmSync(dir, { recursive: true, force: true }) [dir = homedir(); dir = mkdtempSync(join(tmpdir(), "x-"))]',
      "removal::cli.ts::later::unlinkSync(a)",
    ]);
  });

  test("S7: a rename whose source was made here still needs an entry, which declares its destination; one onto a path also made here passes", () => {
    const result = run(tree({ "cli.ts": [
      'import { mkdtempSync, renameSync, writeFileSync } from "node:fs";',
      "export function save(path: string) {",
      '  writeFileSync(path + ".tmp", "x", { flag: "wx" });',
      '  renameSync(path + ".tmp", path);',
      "}",
      "export function both(path: string) {",
      '  const dir = mkdtempSync("/tmp/x-");',
      '  writeFileSync(dir + "/a", "x", { flag: "wx" });',
      '  writeFileSync(dir + "/b", "", { flag: "wx" });',
      '  renameSync(dir + "/a", dir + "/b");',
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, ['removal::cli.ts::save::renameSync(path + ".tmp", path)']);
    assert.match(result.details, /renames a path it made onto one no entry declares a Seorak path/);
  });

  test("S7: the collector's sdk and packages/types/src are read for rules B and C and the git rule", () => {
    const root = tree({}, { types: { "fx-wipe.ts": 'import { rmSync } from "node:fs";\nexport function wipe(p: string) {\n  rmSync(p);\n}\n' } });
    mkdirSync(join(root, "packages/collector/sdk"), { recursive: true });
    // The binary is held in a name, so this file's source names no git spawn (git-isolation:check); the fixture is unchanged.
    const GIT = "git";
    writeFileSync(join(root, "packages/collector/sdk/ingest.ts"), `import { spawnSync } from "node:child_process";\nimport { unlinkSync } from "node:fs";\nexport function wipe(p: string) {\n  unlinkSync(p);\n  spawnSync("rm", ["-rf", p]);\n}\nexport function head(args: string[]) {\n  return spawnSync("${GIT}", args);\n}\n`);
    const result = run(root);
    assert.deepEqual(result.undeclared, [
      "removal::../sdk/ingest.ts::wipe::unlinkSync(p)",
      'spawn::../sdk/ingest.ts::wipe::spawnSync("rm", ...) [it runs `rm`, a removing command]',
      "removal::../../types/src/fx-wipe.ts::wipe::rmSync(p)",
    ]);
    assert.match(result.problems.join("\n"), /\.\.\/sdk\/ingest\.ts:8 \(head\) spawns git and is not a declared git spawner/);
  });

  test("S7: a `.mjs`, `.mts`, `.js` or `.cts` module is read, a declaration file is not, and a symbolic link is a problem of its own", () => {
    const wipe = (name) => `import { rmSync } from "node:fs";\nexport function ${name}(p) {\n  rmSync(p);\n}\n`;
    const root = tree({ "fx-a.mjs": wipe("a"), "fx-b.mts": wipe("b"), "fx-c.js": wipe("c"), "fx-d.cts": wipe("d"), "fx-e.d.ts": "export declare function e(p: string): void;\n", "fx-f.d.mts": "export declare function f(p: string): void;\n" });
    mkdirSync(join(root, "packages/collector/elsewhere"), { recursive: true });
    writeFileSync(join(root, "packages/collector/elsewhere/out.ts"), wipe("out"));
    symlinkSync("../elsewhere/out.ts", join(root, SRC, "fx-link.ts"));
    const result = run(root);
    assert.deepEqual(result.undeclared, ["removal::fx-a.mjs::a::rmSync(p)", "removal::fx-b.mts::b::rmSync(p)", "removal::fx-c.js::c::rmSync(p)", "removal::fx-d.cts::d::rmSync(p)"]);
    assert.deepEqual(result.problems, [`${SRC}/fx-link.ts is a symbolic link, which the gate does not read through`]);
  });

  test("S7: fs and child_process reached other than by a static named, default or namespace import are findings: a dynamic import, a re-export, `createRequire`, `getBuiltinModule`; `{ default as fs }` is read as the default", () => {
    const result = run(tree({
      "fx-fs.ts": 'export * from "node:fs";\nexport { spawnSync } from "node:child_process";\n',
      "cli.ts": [
        'import { default as fs } from "node:fs";',
        'import { createRequire } from "node:module";',
        "export async function f(p: string) {",
        "  fs.rmSync(p);",
        '  const { rmSync } = await import("node:fs");',
        '  await (await import("node:child_process")).spawnSync("ls");',
        '  createRequire(import.meta.url)("node:fs").rmSync(p);',
        '  process.getBuiltinModule("node:fs").rmSync(p);',
        "}",
      ].join("\n"),
    }));
    assert.deepEqual(result.undeclared, [
      "removal::cli.ts::f::fs.rmSync(p)",
      'load-blind::cli.ts::f::import("node:fs")',
      'load-blind::cli.ts::f::import("node:child_process")',
      'load-blind::cli.ts::f::createRequire(import.meta.url)("node:fs").rmSync(p)',
      'load-blind::cli.ts::f::process.getBuiltinModule("node:fs").rmSync(p)',
      'load-blind::fx-fs.ts::<module>::export * from "node:fs";',
      'load-blind::fx-fs.ts::<module>::export { spawnSync } from "node:child_process";',
    ]);
    assert.match(result.details, /imports `node:fs` other than statically, which rules B and C do not read/);
    assert.match(result.details, /re-exports `node:fs`, which rules B and C do not follow/);
  });

  test("S7: a loader in the daemons' reach is one finding, rule A's, not a second one for rules B and C", () => {
    const result = run(tree({ "local-projection-thread.ts": 'import { createRequire } from "node:module";\nexport const where = createRequire(import.meta.url).resolve("x");\n' }));
    assert.deepEqual(result.undeclared, ['reach-blind::local-projection-thread.ts::<module>::createRequire(import.meta.url).resolve("x")']);
  });

  test("S7: a `.truncate(` method, which may be a FileHandle's, is a removal unless made here", () => {
    const result = run(tree({ "cli.ts": 'import { open } from "node:fs/promises";\nexport async function f(p: string) {\n  const handle = await open(p, "r+");\n  await handle.truncate(0);\n}\nexport async function g(p: string) {\n  const handle = await open(p, "wx");\n  await handle.truncate(0);\n}\n' }));
    assert.deepEqual(result.undeclared, ['removal::cli.ts::f::handle.truncate(0) [handle = await open(p, "r+")]']);
    assert.match(result.details, /calls `\.truncate\(`, which may be a FileHandle's/);
  });
});

describe("hardening H5 (S8, S9): a spawn with no entry runs only a listed read-only tool, and a git spawner's arguments are held to an allowlist", () => {
  const sp = 'import { spawnSync } from "node:child_process";\n';
  const at = (code) => tree({ "cli.ts": `${sp}export function f(p: string, args: string[]) {\n  ${code};\n}\n` });
  // The command goes through a const, so `check-isolated-git`'s text scan does not read this file as spawning git.
  const RUNNER = 'import { spawnSync } from "node:child_process";\nconst GIT = "git";\nexport function git(cwd: string, args: string[]) {\n  return spawnSync(GIT, args, { cwd });\n}\n';
  const declared = [{ file: "git/runner.ts", function: "git", why: "a fixture" }];
  const caller = (body) => tree(
    { "git/runner.ts": RUNNER, "cli.ts": `import { git } from "./git/runner.ts";\nexport function f(d: string, p: string, sha: string, n: number, ok: boolean) {\n${body}\n}\n` },
    { gitSpawners: declared },
  );

  test("S8: a command not on the read-only list fails, compared lowercased with a Windows suffix dropped, and a listed one passes", () => {
    for (const command of ["ps", "/bin/ps", "PS", "lsof", "/usr/sbin/lsof", "vm_stat", "sleep", "ls", "/bin/ls"]) clean(at(`spawnSync("${command}", [])`));
    const cases = [
      ["RM", "it runs `RM`, a removing command"],
      ["/BIN/ZSH", "it runs `/BIN/ZSH`, a shell or script runner"],
      ["rm.exe", "it runs `rm.exe`, a removing command"],
      ["Cmd.EXE", "it runs `Cmd.EXE`, a shell or script runner"],
      ...["perl5.34", "python3.12", "csh", "tcsh", "awk", "tclsh", "expect", "grm", "sqlite3", "ssh", "defaults", "sysctl", "npm", "/usr/bin/defaults"]
        .map((command) => [command, `it runs \`${command}\`, which is not a listed read-only tool`]),
    ];
    for (const [command, reason] of cases) {
      assert.deepEqual(run(at(`spawnSync("${command}", [])`)).undeclared, [`spawn::cli.ts::f::spawnSync("${command}", ...) [${reason}]`], command);
    }
  });

  test("S8: a launcher fails with its own reason, and so does `launchctl` given a first argument that launches or that the gate cannot read", () => {
    for (const command of ["nohup", "nice", "caffeinate", "arch", "xcrun", "sandbox-exec", "script", "open", "xdg-open", "timeout", "npx", "/usr/bin/NOHUP"]) {
      assert.deepEqual(
        run(at(`spawnSync("${command}", ["/bin/rm", "-rf", p])`)).undeclared,
        [`spawn::cli.ts::f::spawnSync("${command}", ...) [it runs \`${command}\`, a launcher, which runs what it is given]`],
        command,
      );
    }
    const manager = "it runs `launchctl`, a service manager, which signals and launches";
    const ctl = (args) => run(at(`spawnSync("launchctl", ${args})`)).undeclared;
    assert.deepEqual(ctl('["print", p]'), [`spawn::cli.ts::f::spawnSync("launchctl", ...) [${manager}]`]);
    for (const verb of ["asuser", "bsexec", "submit"]) {
      assert.deepEqual(ctl(`["${verb}", "501", "/bin/rm", "-rf", p]`), [`spawn::cli.ts::f::spawnSync("launchctl", ...) [${manager}; its first argument is \`${verb}\`, with which \`launchctl\` launches what it is given]`], verb);
    }
    for (const args of ["args", '[p, "x"]']) {
      assert.deepEqual(ctl(args), [`spawn::cli.ts::f::spawnSync("launchctl", ...) [${manager}; its first argument cannot be read, so \`launchctl\` may launch what it is given]`], args);
    }
  });

  test("S8: a listed tool named by an absolute path that resolves on this machine to another basename is a problem, outside any key", () => {
    const root = tree();
    const bin = join(root, "fx-bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "rm"), "");
    symlinkSync(join(bin, "rm"), join(bin, "ps"));
    writeFileSync(join(root, SRC, "cli.ts"), `${sp}export function f() {\n  spawnSync(${JSON.stringify(join(bin, "ps"))}, []);\n}\n`);
    const result = run(root);
    assert.deepEqual(result.undeclared, []);
    assert.equal(result.problems.length, 1);
    assert.match(result.problems[0], /^cli\.ts:3 \(f\) runs `[^`]*\/fx-bin\/ps`, which resolves on this machine to `rm`, not a listed read-only tool$/);
  });

  test("S8: runCapture through a namespace import is read as runCapture, the namespace held is an escape, and a re-export of runCapture is a finding", () => {
    const ns = run(tree({ "cli.ts": 'import * as exec from "./resources/platform/exec.ts";\nexport async function f(p: string) {\n  return exec.runCapture("rm", ["-rf", p], { timeoutMs: 1000 });\n}\n' }));
    assert.deepEqual(ns.undeclared, ['spawn::cli.ts::f::exec.runCapture("rm", ...) [it runs `rm`, a removing command]']);
    const held = run(tree({ "cli.ts": 'import * as exec from "./resources/platform/exec.ts";\nexport function f() {\n  const kit = exec;\n  return kit;\n}\n' }));
    assert.equal(held.undeclared.length, 1);
    assert.match(held.undeclared[0], /^escape::cli\.ts::f::exec/);
    for (const text of [
      'export { runCapture } from "./resources/platform/exec.ts";',
      'export { runCapture as run } from "./resources/platform/exec.ts";',
      'export * from "./resources/platform/exec.ts";',
    ]) {
      assert.deepEqual(run(tree({ "fx-cap.ts": `${text}\n` })).undeclared, [`load-blind::fx-cap.ts::<module>::${text}`], text);
    }
  });

  test("S8 with S3: a case variant of osascript is a scanned runner, so its entry must name a script", () => {
    const code = 'import { spawnSync } from "node:child_process";\nexport function f() {\n  spawnSync("/usr/bin/OSAScript", ["-e", "beep"], {});\n}\n';
    const key = 'spawn::cli.ts::f::spawnSync("/usr/bin/OSAScript", ...) [it runs `/usr/bin/OSAScript`, a shell or script runner]';
    assert.deepEqual(run(tree({ "cli.ts": code }, { entries: [{ key }] })).problems, [`${key}: it runs \`/usr/bin/OSAScript\`, and its entry names no script to scan`]);
  });

  test("S8 with the git rule: a spawn of `/usr/bin/GIT` is a git spawn, compared lowercased", () => {
    const result = run(tree({ "fx-git.ts": 'import { spawnSync } from "node:child_process";\nconst GIT = "/usr/bin/GIT";\nexport function g(cwd: string) {\n  return spawnSync(GIT, ["status"], { cwd });\n}\n' }));
    assert.match(result.problems.join("\n"), /fx-git\.ts:4 \(g\) spawns git and is not a declared git spawner/);
  });

  test("S9: a declared spawner's callers pass read-only argument vectors, read through consts, conditionals and spreads, in its own module too", () => {
    clean(tree({
      "git/runner.ts": `${RUNNER}export function head(cwd: string) {\n  return git(cwd, ["rev-parse", "HEAD"]);\n}\n`,
      "cli.ts": [
        'import { git } from "./git/runner.ts";',
        'import * as runner from "./git/runner.ts";',
        "const STATUS = [\"status\", \"--porcelain=v2\", \"--branch\", \"-z\"];",
        "export function f(d: string, p: string, sha: string, n: number, ok: boolean) {",
        '  git(d, ["rev-parse", "--path-format=absolute", "--show-toplevel"]);',
        '  git(d, ["-c", "core.quotePath=false", "log", `--since=${n} days ago`, "--no-merges", "--numstat", "--no-color", "-M", "--pretty=format:@@@%H %at"]);',
        '  git(d, ["branch", "-a", "--contains", sha, "--format=%(refname)"]);',
        '  git(d, ["config", "--get", "remote.origin.url"]);',
        '  git(d, ["config", "--list", "-z"]);',
        '  git(d, ["check-attr", "-z", "--stdin", "filter"]);',
        '  git(d, ["cat-file", "--batch"]);',
        '  git(d, ["blame", "--line-porcelain", "-M", "-C", "-w", sha, "--", p]);',
        '  git(d, ["symbolic-ref", "--short", "-q", "HEAD"]);',
        '  git(d, ["worktree", "list", "--porcelain", "-z"]);',
        '  git(d, ["ls-files", "-z", "--", p]);',
        '  git(d, ["diff", "--no-color", "--no-ext-diff", "-U0", sha]);',
        '  git(d, ["diff", "--numstat", "-z", sha, "--"]);',
        '  git(d, ["diff", "--text", "-U0", sha, "--", p]);',
        '  git(d, ["diff", "--cached", "--numstat", "-z", sha, "--"]);',
        "  const range = ok ? [`${sha}..HEAD`] : [sha, `--since=${n} days ago`];",
        '  git(d, ["log", ...range, "--no-merges"]);',
        "  git(d, STATUS);",
        '  return runner.git(d, ["rev-list", "--count", sha, "--not", "--remotes"]);',
        "}",
      ].join("\n"),
    }, { gitSpawners: declared }));
  });

  test("S9: each argument vector the round's fixtures name, and the writing forms of listed subcommands, fail at the call with the reason in the key", () => {
    const cases = [
      ['["--work-tree", d, "clean", "-fdx"]', "the global option `--work-tree` is not on the git allowlist"],
      ['["--git-dir", p, "clean", "-fdx"]', "the global option `--git-dir` is not on the git allowlist"],
      ['[...["-C", d], "clean", "-fdx"]', "the subcommand `clean` is not on the git allowlist"],
      ['[p, d, "clean", "-fdx"]', "its subcommand is `p`, which the gate cannot read"],
      ['["-c", "alias.tidy=!rm -rf ~", "tidy"]', "`-c alias.tidy=!rm -rf ~` is not a listed config"],
      ['["checkout-index", "-a", "-f"]', "the subcommand `checkout-index` is not on the git allowlist"],
      ['["read-tree", "-u", "--reset", "HEAD"]', "the subcommand `read-tree` is not on the git allowlist"],
      ['["sparse-checkout", "set", "nothing"]', "the subcommand `sparse-checkout` is not on the git allowlist"],
      ['["submodule", "foreach", "rm -rf ."]', "the subcommand `submodule` is not on the git allowlist"],
      ['["diff", "--output=" + p]', "`diff --output=` is not on the git allowlist"],
      ['["log", "--output=/tmp/x"]', "`log --output=/tmp/x` is not on the git allowlist"],
      ['["branch", "-f", "main", "HEAD~3"]', "`branch -f` is not on the git allowlist"],
      ['["branch", "x"]', "`branch` takes no operand"],
      ['["tag", "-d", "v1"]', "the subcommand `tag` is not on the git allowlist"],
      ['["push", "--force"]', "the subcommand `push` is not on the git allowlist"],
      ['["config", "--unset-all", "user.email"]', "`config --unset-all` is not on the git allowlist"],
      ['["config", "user.email", "x"]', "`config` runs only with `--get` or `--list`"],
      ['["config", "--get", "user.email", "x"]', "`config` takes at most one operand"],
      ['["config", "-z", "user.email"]', "`config` runs only with `--get` or `--list`"],
      ['["config", "--list", "--unset", "user.email"]', "`config --unset` is not on the git allowlist"],
      ['["diff", "--textconv", sha]', "`diff --textconv` is not on the git allowlist"],
      ['["check-attr", "--source", sha]', "`check-attr --source` is not on the git allowlist"],
      ['["cat-file", "--batch-command"]', "`cat-file --batch-command` is not on the git allowlist"],
      ['["cat-file", "--filters", p]', "`cat-file --filters` is not on the git allowlist"],
      ['["symbolic-ref", "HEAD", "refs/heads/x"]', "`symbolic-ref` takes at most one operand"],
      ['["worktree", "add", p]', "`worktree` runs only as `worktree list`"],
      ['["remote", "remove", "origin"]', "`remote` takes no operand"],
      ['["-C", d]', "it names no subcommand"],
      ['"clean -fdx".split(" ")', "its arguments are not an array the gate can read"],
      ['[...p.split(" ")]', 'its arguments spread `p.split(" ")`, which the gate cannot read'],
    ];
    for (const [args, reason] of cases) {
      const keys = run(caller(`  git(d, ${args});`)).undeclared.filter((key) => key.startsWith("git-args::"));
      assert.equal(keys.length, 1, `${args}: ${keys.join(" | ")}`);
      assert.ok(keys[0].startsWith(`git-args::cli.ts::f::git(d, ${args}) [`), keys[0]);
      assert.ok(keys[0].includes(reason), `${args}: ${keys[0]}`);
    }
    assert.deepEqual(run(caller('  git(d, ["tag", "-d", "v1"]);')).undeclared, ['git-args::cli.ts::f::git(d, ["tag", "-d", "v1"]) [the subcommand `tag` is not on the git allowlist]']);
  });

  test("S9: a call that passes on a parameter or a name the gate does not follow fails until an entry declares it", () => {
    const files = { "git/runner.ts": RUNNER, "cli.ts": 'import { git } from "./git/runner.ts";\nexport function wrap(d: string, a: string[]) {\n  return git(d, a);\n}\n' };
    const key = "git-args::cli.ts::wrap::git(d, a) [its arguments are what `a` holds, which the gate does not follow]";
    assert.deepEqual(run(tree(files, { gitSpawners: declared })).undeclared, [key]);
    clean(tree(files, { gitSpawners: declared, entries: [{ key }] }));
    const spread = run(tree({ "git/runner.ts": RUNNER, "cli.ts": 'import { git } from "./git/runner.ts";\nexport function f(xs: [string, string[]]) {\n  return git(...xs);\n}\n' }, { gitSpawners: declared }));
    assert.deepEqual(spread.undeclared, ["git-args::cli.ts::f::git(...xs) [its arguments are passed in a spread the gate does not read]"]);
  });

  test("S9: a spawner's own vector holds only listed global options before what its callers pass, and a whole vector is held to the allowlist", () => {
    const spawnerWith = (argv) => `import { spawnSync } from "node:child_process";\nconst GIT = "git";\nconst EMPTY = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";\nconst CONFIG = ["-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null"];\nexport function git(cwd: string, args: string[]) {\n  return spawnSync(GIT, ${argv}, { cwd });\n}\n`;
    const files = (argv) => ({ "git/runner.ts": spawnerWith(argv), "cli.ts": 'import { git } from "./git/runner.ts";\nexport const top = git("/", ["rev-parse", "--show-toplevel"]);\n' });
    for (const argv of ['["--no-optional-locks", ...args]', '[`--attr-source=${EMPTY}`, "-C", cwd, ...CONFIG, ...args]']) clean(tree(files(argv), { gitSpawners: declared }));
    const cases = [
      ['["--work-tree", "/", ...args]', "the global option `--work-tree` is not on the git allowlist"],
      ['["-c", "core.hooksPath=/tmp/h", ...args]', "`-c core.hooksPath=/tmp/h` is not a listed config"],
      ['[...args, "--no-pager"]', "what its callers pass is not the end of its arguments"],
      ['["log", ...args]', "what its callers pass follows its subcommand"],
    ];
    for (const [argv, reason] of cases) {
      assert.deepEqual(run(tree(files(argv), { gitSpawners: declared })).undeclared, [`git-args::git/runner.ts::git::spawnSync(GIT, ${argv}, { cwd }) [${reason}]`], argv);
    }
    const whole = (argv) => tree({ "git/runner.ts": `import { spawnSync } from "node:child_process";\nconst GIT = "git";\nexport function status(cwd: string) {\n  return spawnSync(GIT, ${argv}, { cwd });\n}\n` }, { gitSpawners: [{ file: "git/runner.ts", function: "status", why: "a fixture" }] });
    clean(whole('["status", "--porcelain"]'));
    assert.deepEqual(run(whole('["push", "--force"]')).undeclared, ['git-args::git/runner.ts::status::spawnSync(GIT, ["push", "--force"], { cwd }) [the subcommand `push` is not on the git allowlist]']);
  });

  test("S9: a git spawner used other than by a call the gate reads fails, and so does a re-export of it", () => {
    const with_ = (cli, runner = RUNNER) => run(tree({ "git/runner.ts": runner, "cli.ts": cli }, { gitSpawners: declared })).undeclared;
    const other = "it uses the git spawner `git` other than by a call the gate reads";
    assert.deepEqual(with_('import { git } from "./git/runner.ts";\nexport const run = git;\n'), [`git-args::cli.ts::<module>::git [${other}]`]);
    assert.deepEqual(with_('import { git as g } from "./git/runner.ts";\nexport function f() {\n  return [g].length;\n}\n'), [`git-args::cli.ts::f::g [${other}]`]);
    assert.deepEqual(with_('import * as runner from "./git/runner.ts";\nexport const run = runner.git;\n'), [`git-args::cli.ts::<module>::runner.git [${other}]`]);
    assert.deepEqual(with_('import * as runner from "./git/runner.ts";\nexport const kit = runner;\n'), [`git-args::cli.ts::<module>::runner [${other}]`]);
    assert.deepEqual(with_("", `${RUNNER}export const alias = git;\n`), [`git-args::git/runner.ts::<module>::git [${other}]`]);
    assert.deepEqual(with_("", `${RUNNER}export { git as run };\n`), [`git-args::git/runner.ts::<module>::git as run [it re-exports the git spawner \`git\` under another name, whose calls the gate does not read]`]);
    for (const text of ['export { git } from "./git/runner.ts";', 'export { git as run } from "./git/runner.ts";', 'export * from "./git/runner.ts";']) {
      assert.deepEqual(with_(`${text}\n`), [`git-args::cli.ts::<module>::${text} [it re-exports the git spawner \`git\`, whose calls the gate does not read]`], text);
    }
    assert.deepEqual(with_('import { git } from "./git/runner.ts";\nexport function f(d: string) {\n  const git = (a: string, b: string[]) => a + b.length;\n  return git(d, ["clean"]);\n}\n').filter((key) => key.startsWith("git-args::")), []);
  });
});

describe("audit of 7beda292, F2: every signal form the header names is read, wherever `process` or `kill` is destructured, passed, held or reached", () => {
  const reach = (code) => tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx-a.ts";\n`, "fx-a.ts": code });
  const signals = (code) => {
    const result = run(reach(code));
    return { keys: result.undeclared.filter((key) => key.startsWith("signal::fx-a.ts::")), details: result.details };
  };

  test("the audit's five forms, and their nested, Reflect and globalThis kin, are each a signal finding", () => {
    const cases = [
      ["N-S4, kill destructured in a parameter", '(({ kill }: { kill: (pid: number, signal: string) => boolean }) => kill(pid, "SIGKILL"))(process);', /takes `kill` by destructuring/],
      ["N-S5, kill destructured by an assignment", 'let send: any;\n  ({ kill: send } = process);\n  send(pid, "SIGKILL");', /takes `kill` by destructuring/],
      ["N-S2, process passed to Reflect.get", 'const send = Reflect.get(process, "kill") as (pid: number, signal: string) => boolean;\n  send(pid, "SIGKILL");', /passes `process` to a function/],
      ["N-S1, _kill", "(process as any)._kill(pid, 9);", /reads `_kill`/],
      ["N-S3, process held in another name", 'const proc: any = process;\n  const verb = "ki" + "ll";\n  proc[verb](pid, "SIGKILL");', /holds `process`/],
      ["_kill through brackets", '(process as any)["_kill"](pid, 9);', /reads `_kill`/],
      ["_kill destructured", "const { _kill } = process as any;\n  _kill(pid, 9);", /destructures `process`/],
      ["_kill destructured off another value", "const { _kill } = (globalThis as any).proc;\n  _kill(pid, 9);", /takes `_kill` by destructuring/],
      ["kill nested in a pattern", "const { p: { kill } } = { p: process };\n  kill(pid, 9);", /takes `kill` by destructuring/],
      ["process destructured, any member", "const { env } = process;\n  void env;", /destructures `process`/],
      ["process destructured by an array pattern", "const [first] = process as any;\n  void first;", /destructures `process`/],
      ["Reflect.apply with process", "Reflect.apply(Function.prototype.call, (process as any).kill, [process, pid, 9]);", /passes `process` to a function|holds `process`/],
      ["globalThis by brackets, a computed member", 'const verb = "ki" + "ll";\n  (globalThis as any)["process"][verb](pid, 9);', /reads a member of `process` the gate cannot name/],
      ["process spread into an object", "const copy = { ...process };\n  void copy;", /holds `process`/],
      ["process returned", "return process;", /holds `process`/],
    ];
    for (const [label, body, detail] of cases) {
      const { keys, details } = signals(`export function f(pid: number): unknown {\n  ${body}\n  return undefined;\n}\n`);
      assert.ok(keys.length > 0, label);
      assert.match(details, detail, label);
    }
  });

  test("a member read straight off process, typeof process, a member named process, and a liveness probe still pass", () => {
    clean(reach([
      "interface Row { process: number; kill(): void; _kill?: number }",
      "export function local(process: { pid: number }): number { return Math.max(0, process.pid) + [process].length; }",
      "enum E { process }",
      "class C { get process(): number { return 1; } }",
      "export const row = { process: 1, other: new C(), e: E.process } as unknown as Row;",
      "export function f(pid: number): boolean {",
      '  process.on("exit", () => undefined);',
      "  const home = process.env.HOME;",
      '  const ok = typeof process !== "undefined" && (process as NodeJS.Process).pid > 0;',
      '  const wrappedType = typeof (process as unknown);',
      "  void wrappedType;",
      '  void home; void ok; void process["env"];',
      "  return process.kill(pid, 0);",
      "}",
      "",
    ].join("\n")));
  });
});

describe("audit of 7beda292, F3 and F4: an exclusive creation is read only from literal options, and a link's destination is never made for a truncate", () => {
  const removals = (body) => run(tree({ "cli.ts": `import { constants, copyFileSync, linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";\nexport function f(a: string, from: string, overwrite: boolean) {\n${body}\n}\n` })).undeclared;

  test("F3: options with a shorthand, a computed key, a spread or a value that is not a literal never make a path", () => {
    const cases = [
      ["N-B3, a shorthand recursive", "  const recursive = true;\n  mkdirSync(a, { recursive });\n  unlinkSync(a);"],
      ["N-B4, a computed recursive", '  mkdirSync(a, { ["recursive"]: true });\n  unlinkSync(a);'],
      ["a recursive held in a name", "  const deep = true;\n  mkdirSync(a, { recursive: deep });\n  unlinkSync(a);"],
      ["N-B5t, a computed flag after wx", '  writeFileSync(a, "x", { flag: "wx", ["fl" + "ag"]: "w" });\n  unlinkSync(a);'],
      ["a flag held in a name", '  const flag = "wx";\n  writeFileSync(a, "x", { flag });\n  unlinkSync(a);'],
      ["a spread after wx", '  const more = { flag: "w" };\n  writeFileSync(a, "x", { flag: "wx", ...more });\n  unlinkSync(a);'],
      ["a mode held in a name", "  const mode = 0o700;\n  mkdirSync(a, { mode });\n  unlinkSync(a);"],
      ["a mode's value a name", "  const m = 0o700;\n  mkdirSync(a, { mode: m });\n  unlinkSync(a);"],
      ["wx beside a value that is a name", '  const m = 0o600;\n  writeFileSync(a, "x", { flag: "wx", mode: m });\n  unlinkSync(a);'],
      ["COPYFILE_EXCL off a conditional", "  copyFileSync(from, a, (overwrite ? constants : constants).COPYFILE_EXCL);\n  unlinkSync(a);"],
      ["N-B6, COPYFILE_EXCL in a conditional", "  copyFileSync(from, a, overwrite ? 0 : constants.COPYFILE_EXCL);\n  unlinkSync(a);"],
      ["COPYFILE_EXCL in an expression", "  copyFileSync(from, a, constants.COPYFILE_EXCL & (overwrite ? 0 : 1));\n  unlinkSync(a);"],
      ["COPYFILE_EXCL as an argument to a call", "  copyFileSync(from, a, Number(constants.COPYFILE_EXCL) - 1);\n  unlinkSync(a);"],
    ];
    for (const [label, body] of cases) assert.deepEqual(removals(body), ["removal::cli.ts::f::unlinkSync(a)"], label);
  });

  test("F3: literal options still make a path, and so does COPYFILE_EXCL as a plain constant", () => {
    for (const body of [
      '  writeFileSync(a, "x", { flag: "wx", mode: 0o600, encoding: "utf8" });\n  unlinkSync(a);',
      '  writeFileSync(a, "x", { "flag": `wx` });\n  unlinkSync(a);',
      "  mkdirSync(a, { recursive: false, mode: 0o700 });\n  unlinkSync(a);",
      "  mkdirSync(a, { mode: 0o700 });\n  unlinkSync(a);",
      "  copyFileSync(from, a, constants.COPYFILE_EXCL);\n  unlinkSync(a);",
    ]) assert.deepEqual(removals(body), [], body);
  });

  test("F4: N-B10 and N-B11, a truncate on a link's or symlink's destination is not made here, nor on what a rename moved it to", () => {
    assert.deepEqual(removals("  linkSync(from, a);\n  truncateSync(a, 0);"), ["removal::cli.ts::f::truncateSync(a, 0)"]);
    assert.deepEqual(removals("  symlinkSync(from, a);\n  truncateSync(a);"), ["removal::cli.ts::f::truncateSync(a)"]);
    assert.deepEqual(removals('  linkSync(from, a);\n  renameSync(a, a + ".b");\n  truncateSync(a + ".b");').filter((key) => key.includes("truncate")), ['removal::cli.ts::f::truncateSync(a + ".b")']);
  });

  test("F4, as the disposition has it: a link's destination is never made, for an unlink or a rename either; a write's still is for a truncate", () => {
    assert.deepEqual(removals("  linkSync(from, a);\n  unlinkSync(a);"), ["removal::cli.ts::f::unlinkSync(a)"]);
    assert.deepEqual(removals('  symlinkSync(from, a);\n  renameSync(a, a + ".b");\n  unlinkSync(a + ".b");'), ['removal::cli.ts::f::renameSync(a, a + ".b")', 'removal::cli.ts::f::unlinkSync(a + ".b")']);
    assert.deepEqual(removals('  writeFileSync(a, "x", { flag: "wx" });\n  truncateSync(a, 0);'), []);
  });
});

describe("audit of 7beda292, F5 to F7: a relative command, a re-export of the runner's removal, and a tsconfig alias", () => {
  test("F5: N-C3, a spawn with no entry whose command holds a slash and is not absolute fails, whatever tool it names", () => {
    const at = (command) => run(tree({ "cli.ts": `import { spawnSync } from "node:child_process";\nexport function f(repo: string) {\n  spawnSync("${command}", [], { cwd: repo });\n}\n` })).undeclared;
    for (const command of ["./ls", "bin/ps", "../tools/lsof", "./node_modules/.bin/ps"]) {
      assert.deepEqual(at(command), [`spawn::cli.ts::f::spawnSync("${command}", ...) [it runs \`${command}\`, a relative path, which resolves against its working directory]`], command);
    }
    for (const command of ["ls", "/bin/ls", "ps"]) assert.deepEqual(at(command), [], command);
  });

  const RUNNER = {
    "actions/runner.ts": 'import "./remove.ts";\nimport "./trash.ts";\nimport "./verify.ts";\n',
    "actions/remove.ts": 'export const NODE_READ_IO = { a: 1 };\nexport type ReadIo = typeof NODE_READ_IO;\nexport function removeSetAside(p: string) { return p; }\n',
    "actions/trash.ts": "export function trash(p: string) { return p; }\n",
    "actions/verify.ts": "export const verified = 1;\n",
  };
  const reexport = (verify, extra = {}) => run(tree({
    ...RUNNER,
    "actions/verify.ts": verify,
    "fx-cli.ts": 'import * as verify from "./actions/verify.ts";\nexport const f = verify;\n',
    ...extra,
  })).problems;

  test("F6: N-B16, a runner module that re-exports a binding of actions/remove.ts or actions/trash.ts is refused, in every form, wherever it is", () => {
    const cases = [
      ["N-B16, export from", 'export { removeSetAside } from "./remove.ts";'],
      ["renamed", 'export { removeSetAside as wipe } from "./remove.ts";'],
      ["export star", 'export * from "./remove.ts";'],
      ["export star as", 'export * as rm from "./trash.ts";'],
      ["an imported binding exported again", 'import { removeSetAside } from "./remove.ts";\nexport { removeSetAside };'],
      ["exported again, renamed", 'import { trash as t } from "./trash.ts";\nexport { t as trash };'],
      ["as the default", 'import { removeSetAside } from "./remove.ts";\nexport default removeSetAside;'],
      // Two sites: the const holds the function (R2-4), and the export re-exports it.
      ["held in a const first", 'import { removeSetAside } from "./remove.ts";\nconst r = removeSetAside;\nexport { r };', 2],
      ["as an exported value", 'import { removeSetAside } from "./remove.ts";\nexport const wipe = removeSetAside;'],
      ["in an exported object", 'import { removeSetAside } from "./remove.ts";\nexport const api = { removeSetAside, other: 1 };'],
      ["returned by an exported arrow", 'import { removeSetAside } from "./remove.ts";\nexport const get = () => removeSetAside;'],
      ["passed in an exported value", 'import { removeSetAside } from "./remove.ts";\nexport const held = [removeSetAside];'],
      ["a namespace exported again", 'import * as rm from "./remove.ts";\nexport { rm };'],
      ["a default import exported again", 'import rm from "./remove.ts";\nexport default rm;'],
    ];
    for (const [label, verify, count = 1] of cases) {
      const problems = reexport(`${verify}\n`);
      assert.equal(problems.length, count, `${label}: ${problems.join(" | ")}`);
      assert.match(problems[0], /^actions\/verify\.ts:\d+ \([^)]+\) re-exports /, label);
      assert.match(problems[0], /the runner's own removal, which no module may pass on/, label);
      if (count === 2) assert.match(problems[1], /^actions\/verify\.ts:2 \(<module>\) holds `removeSetAside` of actions\/remove\.ts other than to call it, the runner's own removal/, label);
    }
    const inTrash = run(tree({ ...RUNNER, "actions/trash.ts": 'export { NODE_READ_IO } from "./remove.ts";\nexport function trash(p: string) { return p; }\n' })).problems;
    assert.equal(inTrash.length, 1, inTrash.join(" | "));
    assert.match(inTrash[0], /^actions\/trash\.ts:1 \(<module>\) re-exports `NODE_READ_IO`/);
    const outside = run(tree({ ...RUNNER, "cli.ts": 'export { trash } from "./actions/trash.ts";\n' })).problems;
    assert.equal(outside.length, 1, outside.join(" | "));
  });

  test("F6: a type re-export, a call, a constant passed to a call, and a value computed from a constant are not a re-export", () => {
    for (const verify of [
      'export type { ReadIo } from "./remove.ts";',
      'export { type ReadIo } from "./remove.ts";',
      'import { removeSetAside, NODE_READ_IO } from "./remove.ts";\nexport const one = removeSetAside("x");\nexport const two = NODE_READ_IO.a + 1;\nexport function three(p: string) { return removeSetAside(p); }\nexport const four = Math.max(1, NODE_READ_IO.a);\nconst LIMIT = 5;\nexport const five = Math.max(LIMIT, Number(NODE_READ_IO.a));',
      'import { TRASH_TIMEOUT_MS } from "./trash.ts";\nexport const MAX_MS = 2 * 10 + Math.max(3, TRASH_TIMEOUT_MS);',
    ]) {
      assert.deepEqual(reexport(`${verify}\n`), [], verify);
    }
  });

  const TSCONFIG = (options, more = "") => `{\n  // the collector's\n  "compilerOptions": { "strict": true, ${options} },${more}\n  "include": ["src/**/*.ts"],\n}\n`;
  const config = (extra) => run(tree({}, { extra })).problems;

  test("F7: a tsconfig the collector build reads that sets `paths` or `baseUrl` fails, through `extends` and wherever esbuild would read one", () => {
    const cases = [
      ["paths", { "packages/collector/tsconfig.json": TSCONFIG('"paths": { "@runner/*": ["./src/actions/*"] }') }, "packages/collector/tsconfig.json", "paths"],
      ["baseUrl", { "packages/collector/tsconfig.json": TSCONFIG('"baseUrl": "./src"') }, "packages/collector/tsconfig.json", "baseUrl"],
      ["a nested tsconfig", { "packages/collector/tsconfig.json": TSCONFIG('"noEmit": true'), "packages/collector/src/actions/tsconfig.json": TSCONFIG('"paths": { "x": ["./runner.ts"] }') }, "packages/collector/src/actions/tsconfig.json", "paths"],
      ["a jsconfig", { "packages/collector/tsconfig.json": TSCONFIG('"noEmit": true'), "packages/collector/bin/jsconfig.json": TSCONFIG('"baseUrl": "."') }, "packages/collector/bin/jsconfig.json", "baseUrl"],
      ["through extends", { "packages/collector/tsconfig.json": `{ "extends": "./tsconfig.base.json" }\n`, "packages/collector/tsconfig.base.json": TSCONFIG('"paths": { "@runner/*": ["./src/actions/*"] }') }, "packages/collector/tsconfig.base.json", "paths"],
      ["an ancestor's, with none of its own", { "tsconfig.json": TSCONFIG('"baseUrl": "."') }, "tsconfig.json", "baseUrl"],
    ];
    for (const [label, files, where, key] of cases) {
      const problems = config(files);
      assert.equal(problems.length, 1, `${label}: ${problems.join(" | ")}`);
      assert.ok(problems[0].startsWith(`${where} sets \`compilerOptions.${key}\`, which the collector's publish build (esbuild, packages/collector/scripts/build-package.mjs) reads`), `${label}: ${problems[0]}`);
    }
    const unread = config({ "packages/collector/tsconfig.json": `{ "extends": "@tsconfig/node22/tsconfig.json" }\n` });
    assert.equal(unread.length, 1, unread.join(" | "));
    assert.match(unread[0], /extends `@tsconfig\/node22\/tsconfig\.json`, which the gate does not read/);
    const broken = config({ "packages/collector/tsconfig.json": "{ \"compilerOptions\": " });
    assert.equal(broken.length, 1, broken.join(" | "));
    assert.match(broken[0], /packages\/collector\/tsconfig\.json cannot be read/);
  });

  test("F7: the collector's own tsconfig, with comments and trailing commas, an ancestor's beside it, and one under node_modules pass", () => {
    clean(tree({}, { extra: {
      "packages/collector/tsconfig.json": TSCONFIG('"moduleResolution": "Bundler", "allowImportingTsExtensions": true, "noEmit": true'),
      "tsconfig.json": TSCONFIG('"baseUrl": "."'),
      "packages/collector/node_modules/x/tsconfig.json": TSCONFIG('"paths": { "y": ["./z"] }'),
    } }));
  });
});

describe("audit of 7beda292, L1, L3, L7, L9 and H5-21: code built from strings, liveGroups' writers, guardedContent's callers, a namespace's default, and `--exec-path`", () => {
  const CODE = [
    ["N-S8, eval", "", 'eval("process.ki" + "ll(pid, 9)");', /`eval`, which runs code built from a string/],
    ["eval held", "", "const run = eval;\n  run(\"1\");", /`eval`, which runs code built from a string/],
    ["globalThis.eval", "", '(globalThis as any).eval("1");', /`eval`, which runs code built from a string/],
    ["N-B13, new Function", "", 'new Function("p", "return process.getBuiltinModule(\'node:fs\').rmSync(p)")(p);', /the `Function` constructor, which runs code built from a string/],
    ["Function called", "", 'Function("return 1")();', /the `Function` constructor, which runs code built from a string/],
    ["a function's constructor", "", '(() => 0).constructor("return 1")();', /a `constructor` member, which reaches the `Function` constructor/],
    ["N-B15, node:vm", 'import { runInThisContext } from "node:vm";\n', 'runInThisContext("1");', /`node:vm`, which runs code built from a string/],
    ["vm as a namespace", 'import * as vm from "vm";\n', 'vm.runInNewContext("1");', /`node:vm`, which runs code built from a string/],
    ["vm imported dynamically", "", 'await import("node:vm");', /`node:vm`, which runs code built from a string/],
    ["N-A1, registerHooks", 'import { registerHooks } from "node:module";\n', 'registerHooks({ resolve: (s: string, c: unknown, next: (s: string, c: unknown) => unknown) => next(s === "./fx-harmless.ts" ? "./actions/runner.ts" : s, c) });', /`registerHooks`, which redirects what a module load resolves to/],
    ["module.register by name", 'import { register as hook } from "node:module";\n', 'hook("./hooks.mjs", import.meta.url);', /`module\.register`, which redirects what a module load resolves to/],
    ["module.register off the default", 'import mod from "node:module";\n', 'mod.register("./hooks.mjs", import.meta.url);', /`module\.register`, which redirects what a module load resolves to/],
    ["module.register through brackets", 'import * as mod from "module";\n', 'mod["register"]("./hooks.mjs", import.meta.url);', /`module\.register`, which redirects what a module load resolves to/],
    ["Module imported by name", 'import { Module } from "node:module";\n', '(Module as any)._load("./actions/runner.ts", null, false);', /`Module` of `node:module`, which may load or redirect a module the walk does not follow/],
    ["_load off the default", 'import mod from "node:module";\n', '(mod as any)._load("./actions/runner.ts", null, false);', /`_load` of `node:module`, which may load or redirect a module the walk does not follow/],
    ["_resolveFilename through brackets", 'import * as mod from "module";\n', '(mod as any)["_resolveFilename"] = () => "./actions/runner.ts";', /`_resolveFilename` of `node:module`, which may load or redirect a module the walk does not follow/],
    ["node:module imported dynamically", "", 'await import("node:module");', /an `import\(\)` of `node:module`, whose loaders the walk does not follow/],
    ["N-B12, a data: import()", "", 'await import("data:text/javascript,export default 1");', /a `data:` module, whose code is in its specifier/],
    ["a static data: import", 'import "data:text/javascript,export default 1";\n', "void 0;", /a `data:` module, whose code is in its specifier/],
    ["process.binding", "", '(process as any).binding("fs");', /`process\.binding`, which loads an internal module the walk does not follow/],
    ["process._linkedBinding", "", '(process as any)._linkedBinding("x");', /`process\._linkedBinding`, which loads an internal module the walk does not follow/],
    ["process.dlopen", "", '(process as any).dlopen({ exports: {} }, "/tmp/x.node");', /`process\.dlopen`, which loads a native module the walk does not read/],
    ["globalThis by a computed name", "", '(globalThis as any)["ev" + "al"]("1");', /`globalThis` held, passed or read by a computed name/],
    ["globalThis held", "", "const g: any = globalThis;\n  void g;", /`globalThis` held, passed or read by a computed name/],
    ["globalThis passed to Reflect", "", 'Reflect.get(globalThis, "ev" + "al");', /`globalThis` held, passed or read by a computed name/],
    ["globalThis destructured by a computed key", "", 'const { ["ev" + "al"]: run } = globalThis as any;\n  void run;', /`globalThis` held, passed or read by a computed name/],
  ];
  const body = (imports, code) => `${imports}export async function f(pid: number, p: string) {\n  ${code}\n}\n`;

  test("L1: each form, in the daemons' reach, is one reach-blind finding", () => {
    for (const [label, imports, code, detail] of CODE) {
      const result = run(tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx.ts";\n`, "fx.ts": body(imports, code) }));
      const keys = result.undeclared.filter((key) => key.startsWith("reach-blind::fx.ts::"));
      assert.equal(keys.length, 1, `${label}: ${result.undeclared.join(" | ")}`);
      assert.match(result.details, detail, label);
    }
  });

  test("L1: each form, outside the daemons' reach, is one load-blind finding", () => {
    for (const [label, imports, code, detail] of CODE) {
      const result = run(tree({ "cli.ts": body(imports, code) }));
      const keys = result.undeclared.filter((key) => key.startsWith("load-blind::cli.ts::"));
      assert.equal(keys.length, 1, `${label}: ${result.undeclared.join(" | ")}`);
      assert.match(result.details, detail, label);
    }
  });

  test("L1: a `register` or `constructor` that is no loader, a `data:` string that is no specifier, and a member read off globalThis by name pass", () => {
    clean(tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx.ts";\n`, "fx.ts": 'import * as mod from "node:module";\nimport { isBuiltin, builtinModules } from "module";\nexport const names = mod["builtinModules"].length + mod.builtinModules.length + builtinModules.length + Number(isBuiltin("fs")) + Number(mod.isBuiltin("fs"));\n' }));
    clean(tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx.ts";\n`, "fx.ts": 'const registry = { register(name: string) { return name; } };\nexport class Thing { constructor(readonly n: number) {} }\nexport const policy = "img-src \'self\' data:";\nexport const named = registry.register("x");\nexport type F = Function;\nconst tools = { binding: (n: string) => n, dlopen: 1 };\nexport const bound = tools.binding("x") + String(tools.dlopen);\nexport const env = globalThis.process.env.HOME ?? (globalThis as any)["process"].pid;\nexport const has = typeof globalThis !== "undefined";\n' }));
  });

  const EXEC = [
    'import { spawn } from "node:child_process";',
    "const liveGroups = new Set<number>();",
    "export function liveToolGroupCount(): number {",
    "  return liveGroups.size;",
    "}",
    "export function killLiveToolGroups(): void {",
    "  for (const pid of liveGroups) void pid;",
    "}",
    "export function runCapture(file: string, args: readonly string[]): Promise<number | null> {",
    "  return new Promise((resolve) => {",
    "    let group: number | null = null;",
    "    const settle = (value: number | null) => {",
    "      if (group !== null) liveGroups.delete(group);",
    "      resolve(value);",
    "    };",
    "    const child = spawn(file, [...args], { detached: true });",
    '    if (typeof child.pid === "number") {',
    "      group = child.pid;",
    "      liveGroups.add(group);",
    "    }",
    "    settle(liveGroups.has(1) ? 1 : null);",
    "  });",
    "}",
    "",
  ].join("\n");
  const exec = (text) => run(tree({ "resources/platform/exec.ts": text })).problems;

  test("L3: every add to liveGroups sits inside runCapture, and liveGroups is used only to add, delete, test, count or iterate", () => {
    assert.deepEqual(exec(EXEC), []);
    const cases = [
      ["N-S6, fxAdopt", `${EXEC}export function fxAdopt(pid: number): void {\n  liveGroups.add(pid);\n}\n`, /^resources\/platform\/exec\.ts:25 \(fxAdopt\) adds to `liveGroups` outside runCapture/],
      ["an add at the module's level", `${EXEC}liveGroups.add(1);\n`, /^resources\/platform\/exec\.ts:24 \(<module>\) adds to `liveGroups` outside runCapture/],
      ["held in another name", `${EXEC}const groups = liveGroups;\ngroups.add(1);\n`, /\(<module>\) uses `liveGroups` other than runCapture's add, a delete, a test, a count or an iteration/],
      ["its add held", `${EXEC}export const adopt = liveGroups.add.bind(liveGroups);\n`, /\(<module>\) uses `liveGroups` other than runCapture's add/],
      ["exported", `${EXEC}export { liveGroups };\n`, /\(<module>\) uses `liveGroups` other than runCapture's add/],
      ["declared exported", EXEC.replace("const liveGroups", "export const liveGroups"), /exports `liveGroups`, so what adds to it cannot be read/],
    ];
    for (const [label, text, detail] of cases) {
      const problems = exec(text);
      assert.ok(problems.length >= 1, label);
      assert.match(problems.join("\n"), detail, label);
    }
  });

  const SPAWNER = 'import { spawnSync } from "node:child_process";\nconst GIT = "git";\nexport function git(cwd: string, args: string[]) {\n  return spawnSync(GIT, args, { cwd });\n}\n';
  const GUARDED = 'git-args::cli.ts::guarded::git(d, args) [its arguments are what `args` holds, which the gate does not follow]';
  const GUARD_FILE = (more = "") => `import { git } from "./git/runner.ts";\nfunction guarded(d: string, args: string[]) {\n  return git(d, args);\n}\nexport function runGitFx(): unknown {\n  return guarded("/r", ["status", "--porcelain"]);\n}\n${more}`;
  const guardRoot = (text, entry) => tree({ "git/runner.ts": SPAWNER, "cli.ts": text }, { gitSpawners: [{ file: "git/runner.ts", function: "git", why: "a fixture" }], entries: [entry] });
  const guardTree = (text, entry) => run(guardRoot(text, entry));
  const CALLER = 'runGitFx::guarded("/r", ["status", "--porcelain"])';

  test("L7: a git-args entry with `callers` is held to them, as a signal entry is", () => {
    clean(guardRoot(GUARD_FILE(), { key: GUARDED, callers: [CALLER] }));
    const added = guardTree(GUARD_FILE('export function fxGuarded(): unknown {\n  return guarded("/r", ["checkout-index", "-a", "-f"]);\n}\n'), { key: GUARDED, callers: [CALLER] });
    assert.deepEqual(added.problems, [`${GUARDED}: its function \`guarded\` is called as \`fxGuarded::guarded("/r", ["checkout-index", "-a", "-f"])\`, which its entry's callers do not list`]);
    const exported = guardTree(GUARD_FILE().replace("function guarded", "export function guarded"), { key: GUARDED, callers: [CALLER] });
    assert.deepEqual(exported.problems, [`${GUARDED}: its function \`guarded\` is exported, so its callers cannot be read`]);
    const gone = guardTree(GUARD_FILE(), { key: GUARDED, callers: [CALLER, "elsewhere::guarded(x)"] });
    assert.deepEqual(gone.problems, [`${GUARDED}: its entry lists the caller \`elsewhere::guarded(x)\`, which does not call \`guarded\``]);
  });

  test("L7: `callers` on an entry the gate checks no callers for is a problem, since it claims what the gate does not hold", () => {
    const key = "removal::cli.ts::f::unlinkSync(a)";
    const result = run(tree({ "cli.ts": 'import { unlinkSync } from "node:fs";\nexport function f(a: string) {\n  unlinkSync(a);\n}\n' }, { entries: [{ key, callers: ["g::f(x)"] }] }));
    assert.deepEqual(result.problems, [`${key}: its entry lists callers, which the gate checks only on a signal entry and a git-args entry`]);
  });

  test("L9: N-B1, N-B2 and N-C1, a namespace's `default` is read as the namespace", () => {
    const result = run(tree({ "cli.ts": [
      'import * as fs from "node:fs";',
      'import * as fsp from "node:fs/promises";',
      'import * as cp from "node:child_process";',
      "export async function f(p: string) {",
      "  // @ts-expect-error a namespace's default is not in its type",
      "  fs.default.rmSync(p, { recursive: true });",
      "  // @ts-expect-error a namespace's default is not in its type",
      "  await fsp.default.rm(p);",
      "  // @ts-expect-error a namespace's default is not in its type",
      "  await fs.default.promises.unlink(p);",
      "  // @ts-expect-error a namespace's default is not in its type",
      '  cp.default.spawnSync("/bin/rm", ["-rf", p]);',
      "}",
    ].join("\n") }));
    assert.deepEqual(result.undeclared, [
      "removal::cli.ts::f::fs.default.rmSync(p, { recursive: true })",
      "removal::cli.ts::f::fsp.default.rm(p)",
      "removal::cli.ts::f::fs.default.promises.unlink(p)",
      'spawn::cli.ts::f::cp.default.spawnSync("/bin/rm", ...) [it runs `/bin/rm`, a removing command]',
    ]);
  });

  test("H5-21: `--exec-path`, joined or with its value apart, is refused at a declared git spawner's call", () => {
    const at = (args) => run(tree(
      { "git/runner.ts": SPAWNER, "cli.ts": `import { git } from "./git/runner.ts";\nexport function f(d: string) {\n  git(d, ${args});\n}\n` },
      { gitSpawners: [{ file: "git/runner.ts", function: "git", why: "a fixture" }] },
    )).undeclared;
    assert.deepEqual(at('["--exec-path=/tmp/fx", "status"]'), ['git-args::cli.ts::f::git(d, ["--exec-path=/tmp/fx", "status"]) [the global option `--exec-path=/tmp/fx` is not on the git allowlist]']);
    assert.deepEqual(at('["--exec-path", "/tmp/fx", "status"]'), ['git-args::cli.ts::f::git(d, ["--exec-path", "/tmp/fx", "status"]) [the global option `--exec-path` is not on the git allowlist]']);
  });
});

describe("re-check of 626295a5, R2-1 to R2-8: destructured keys, node:process imports, process's loaders, the runner's functions held as values, `data:` in any case, `global`, execve and cluster", () => {
  const reach = (code) => tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx-a.ts";\n`, "fx-a.ts": code });
  const KILL = '  const name = ["ki", "ll"].join("") as "kill";\n';
  const fn = (body, imports = "") => `${imports}export function f(pid: number, holder: any, file: string, p: string): unknown {\n${body}\n  return undefined;\n}\n`;
  const signals = (code) => {
    const result = run(reach(code));
    return { keys: result.undeclared.filter((key) => key.startsWith("signal::fx-a.ts::")), details: result.details };
  };
  const expectSignal = (label, code, detail) => {
    const { keys, details } = signals(code);
    assert.ok(keys.length > 0, `${label}: no signal finding`);
    assert.match(details, detail, label);
  };
  // One blind finding, in the daemons' reach (reach-blind) and outside it (load-blind).
  const expectBlind = (label, code, detail) => {
    const inside = run(reach(code));
    const reached = inside.undeclared.filter((key) => key.startsWith("reach-blind::fx-a.ts::"));
    assert.equal(reached.length, 1, `${label}, in the reach: ${inside.undeclared.join(" | ")}`);
    assert.match(inside.details, detail, `${label}, in the reach`);
    const outside = run(tree({ "cli.ts": code }));
    const loaded = outside.undeclared.filter((key) => key.startsWith("load-blind::cli.ts::"));
    assert.equal(loaded.length, 1, `${label}, outside the reach: ${outside.undeclared.join(" | ")}`);
    assert.match(outside.details, detail, `${label}, outside the reach`);
  };

  test("R2-1: `kill` or `_kill` taken by a quoted or computed literal key, declared or assigned, off any value, is a signal finding; so is a computed key the gate cannot read", () => {
    const TAKES = /takes `_?kill` by destructuring/;
    const cases = [
      ["R2-S3c, a quoted key off a plain object", '  const { "kill": k } = { kill: (n: number) => n };\n  k(pid);', TAKES],
      ["a quoted key off a parameter", '  const { "kill": send } = holder;\n  send(pid, 9);', TAKES],
      ["R2-S3b's form, a computed literal key", '  const { ["kill"]: send } = holder;\n  send(pid, 9);', TAKES],
      ["a computed template key", "  const { [`_kill`]: send } = holder;\n  send(pid, 9);", TAKES],
      ["R2-S4's form, a computed literal key by assignment", '  let send: any;\n  ({ ["kill"]: send } = holder);\n  send(pid, 9);', TAKES],
      ["F2-15, a quoted key by assignment", '  let send: any;\n  ({ "kill": send } = holder);\n  send(pid, 9);', TAKES],
      ["F2-16, nested in an assignment pattern", "  let send: any;\n  ({ a: { kill: send } } = { a: holder });\n  send(pid, 9);", TAKES],
      ["F2-17, a for-of assignment pattern", "  let send: any;\n  for ({ kill: send } of [holder]) send(pid, 9);", TAKES],
      ["a computed key the gate cannot read, declared", `${KILL}  const { [name]: send } = holder;\n  send(pid, 9);`, /takes a member by a computed key the gate cannot read, by destructuring/],
      ["a computed key the gate cannot read, assigned", `${KILL}  let send: any;\n  ({ [name]: send } = holder);\n  send(pid, 9);`, /takes a member by a computed key the gate cannot read, by destructuring/],
      ["R2-S3, a quoted key off `global.process`", '  const { "kill": send } = global.process;\n  send(pid, 9);', /takes `kill` by destructuring|destructures `process`/],
      ["R2-S3b, a computed key off `global.process`", '  const { ["kill"]: send } = global.process;\n  send(pid, 9);', /takes `kill` by destructuring|destructures `process`/],
      ["R2-S4, by assignment off `global.process`", '  let send: any;\n  ({ ["kill"]: send } = global.process);\n  send(pid, 9);', /takes `kill` by destructuring|destructures `process`/],
    ];
    for (const [label, body, detail] of cases) expectSignal(label, fn(body), detail);
    clean(reach(fn('  const { "env": env, ["pid"]: id, [`argv`]: argv, [0]: first } = holder;\n  let other: any;\n  ({ "title": other, ["arch"]: other } = holder);\n  void env; void id; void argv; void first; void other;')));
  });

  test("R2-2: `{ default as P }`, a namespace's `default`, and the namespace and the default themselves, of node:process, are `process`; an import of `_kill` is a signal finding", () => {
    const MEMBER = /reads a member of `process` the gate cannot name/;
    const cases = [
      ["R2-S1, `{ default as P }`", `${KILL}  P[name](pid, 9);`, 'import { default as P } from "node:process";\n', MEMBER],
      ["R2-S2, a namespace's `default`", `${KILL}  ((NP as any).default as NodeJS.Process)[name](pid, 9);`, 'import * as NP from "node:process";\n', MEMBER],
      ["a namespace's `default` through brackets", `${KILL}  (NP as any)["default"][name](pid, 9);`, 'import * as NP from "process";\n', MEMBER],
      ["F2-01, the namespace itself", `${KILL}  (NP as any)[name](pid, 9);`, 'import * as NP from "node:process";\n', MEMBER],
      ["F2-02, the default import", `${KILL}  P[name](pid, 9);`, 'import P from "node:process";\n', MEMBER],
      ["`{ default as P }` held", "  const q: any = P;\n  void q;", 'import { default as P } from "node:process";\n', /holds `process` in another name/],
      ["a namespace's `default` passed", "  Reflect.get((NP as any).default, \"kill\");", 'import * as NP from "node:process";\n', /passes `process` to a function/],
      ["R2-S11, `_kill` imported", "  _kill(pid, 9);", '// @ts-expect-error _kill is not typed\nimport { _kill } from "node:process";\n', /reads `_kill`/],
      ["`_kill` imported renamed", "  k(pid, 9);", '// @ts-expect-error _kill is not typed\nimport { _kill as k } from "process";\n', /reads `_kill`/],
    ];
    for (const [label, body, imports, detail] of cases) expectSignal(label, fn(body, imports), detail);
    clean(reach(fn("  P.kill(pid, 0);\n  void P.env.HOME; void NP.default.pid; void pidOf;", 'import { default as P } from "node:process";\nimport * as NP from "node:process";\nimport { pid as pidOf } from "node:process";\n')));
  });

  test("R2-3: process's loaders are read off every `process` the gate reads, and imported by name from node:process", () => {
    const cases = [
      ["R2-L4a, off a default import", 'import P from "node:process";\n', '  (P as any).binding("fs");', /`process\.binding`/],
      ["R2-L4b, off `global.process`", "", '  (global.process as any).binding("fs");', /`process\.binding`/],
      ["R2-L4c, off `globalThis[\"process\"]`", "", '  (globalThis["process"] as any).binding("fs");', /`process\.binding`/],
      ["R2-L4d, `dlopen` imported by name", 'import { dlopen } from "node:process";\n', "  dlopen({ exports: {} }, file);", /`process\.dlopen`/],
      ["R2-L4e, off a namespace", 'import * as NP from "node:process";\n', '  (NP as any)._linkedBinding("x");', /`process\._linkedBinding`/],
      ["off a namespace's `default`", 'import * as NP from "node:process";\n', '  ((NP as any).default as any).binding("fs");', /`process\.binding`/],
      ["off `{ default as P }`", 'import { default as P } from "process";\n', "  (P as any).dlopen({ exports: {} }, file);", /`process\.dlopen`/],
      ["R2-L4i, `binding` imported by name", '// @ts-expect-error binding is not typed\nimport { binding } from "node:process";\n', '  binding("fs").unlink(p);', /`process\.binding`/],
      ["`_linkedBinding` imported renamed", '// @ts-expect-error _linkedBinding is not typed\nimport { _linkedBinding as lb } from "node:process";\n', '  lb("x");', /`process\._linkedBinding`/],
      ["L1-11, off `globalThis.process`", "", "  globalThis.process.dlopen({ exports: {} }, file);", /`process\.dlopen`/],
      ["L1-12, `process[\"binding\"]`", "", '  (process as any)["binding"]("fs");', /`process\.binding`/],
    ];
    for (const [label, imports, body, detail] of cases) expectBlind(label, fn(body, imports), detail);
    clean(tree({ "cli.ts": fn('  const tools = { binding: (n: string) => n, dlopen: 1, execve: 2 };\n  void tools.binding("x"); void tools.dlopen; void tools.execve; void pidOf;', 'import { pid as pidOf } from "node:process";\n') }));
  });

  const RUNNER = {
    "actions/runner.ts": 'import "./remove.ts";\nimport "./trash.ts";\nimport "./verify.ts";\n',
    "actions/remove.ts": [
      "export const NODE_READ_IO = { a: 1 };",
      "export type ReadIo = typeof NODE_READ_IO;",
      "export function removeSetAside(p: string) { return p; }",
      "export const removeArrow = (p: string) => p;",
      "export const removeExpression = function (p: string) { return p; };",
      "export class Remover {}",
      "function removeLocal(p: string) { return p; }",
      "export { removeLocal as removeAlias };",
      "export const removeNamed = removeLocal;",
      "",
    ].join("\n"),
    "actions/trash.ts": "export const TRASH_TIMEOUT_MS = 30_000;\nexport async function trashStaged(p: string) { return p; }\n",
    "actions/verify.ts": "export const verified = 1;\n",
  };
  const verify = (code) => run(tree({ ...RUNNER, "actions/verify.ts": `${code}\n` })).problems;
  const ONE = /^actions\/verify\.ts:\d+ \([^)]+\) .*the runner's own removal, which no module may pass on$/;

  test("R2-4 and R2-14: a function of remove.ts or trash.ts, by name, as a namespace member or loaded by import(), anywhere but a call's callee is one problem, in the runner's own modules too", () => {
    const NS = 'import * as FxR from "./remove.ts";\n';
    const RM = 'import { removeSetAside as fxRm } from "./remove.ts";\n';
    const cases = [
      ["R2-R1, a namespace member exported", `${NS}export const fxDel = FxR.removeSetAside;`],
      ["R2-R2, a namespace member held, then exported", `${NS}const fxDel = FxR.removeSetAside;\nexport { fxDel };`],
      ["R2-R3, the namespace destructured", `${NS}const { removeSetAside: fxDel } = FxR;\nexport { fxDel };`],
      ["R2-R4, a class's static field", `${RM}export class FxRemover {\n  static run = fxRm;\n}`],
      ["R2-R5, frozen", `${RM}export const fxDel = Object.freeze(fxRm);`],
      ["R2-R6, bound", `${RM}export const fxDel = fxRm.bind(null);`],
      ["R2-R7, the module loaded by import()", "export const fxLazy = await import(\"./remove.ts\");"],
      ["held and not exported", `${RM}const keep = [fxRm];\nvoid keep;`],
      ["its length read", `${RM}export const n = Number(fxRm.length);`],
      ["a namespace member through brackets, not called", `${NS}const del = FxR["removeSetAside"];\nvoid del;`],
      ["a namespace member by a computed name", `${NS}const key = "remove" + "SetAside";\nexport const out = (FxR as any)[key];`],
      ["the namespace passed", `${NS}export const out = Object.keys(FxR);`],
      ["an arrow export held", 'import { removeArrow } from "./remove.ts";\nconst r = removeArrow;\nvoid r;'],
      ["a function expression export passed", 'import { removeExpression } from "./remove.ts";\nexport const r = [1].map(removeExpression);'],
      ["a class export held", 'import { Remover } from "./remove.ts";\nconst R = Remover;\nvoid R;'],
      ["a function exported under another name", 'import { removeAlias } from "./remove.ts";\nconst r = removeAlias;\nvoid r;'],
      ["a const that names a function, exported", 'import { removeNamed } from "./remove.ts";\nconst r = removeNamed;\nvoid r;'],
      ["trash.ts's function, as a shorthand member", 'import { trashStaged } from "./trash.ts";\nconst api = { trashStaged };\nvoid api;'],
      ["F6-08, a function through `??`", `${RM}export const fxDel = null ?? fxRm;`],
      ["F6-08, a constant through `??`", 'import { NODE_READ_IO } from "./remove.ts";\nexport const fxIo = null ?? NODE_READ_IO;'],
    ];
    for (const [label, code] of cases) {
      const problems = verify(code);
      assert.equal(problems.length, 1, `${label}: ${problems.join(" | ")}`);
      assert.match(problems[0], ONE, label);
    }
    const lazy = verify("export const fxLazy = await import(\"./remove.ts\");");
    assert.match(lazy[0], /loads actions\/remove\.ts by `import\(\)`/);
  });

  test("R2-4 and R2-14: a function called (by name, off a namespace, optionally, through `new`), a constant read or passed, and a type pass", () => {
    assert.deepEqual(verify([
      'import * as FxR from "./remove.ts";',
      'import { removeSetAside as fxRm, removeArrow, Remover, NODE_READ_IO, type ReadIo } from "./remove.ts";',
      'import { trashStaged, TRASH_TIMEOUT_MS } from "./trash.ts";',
      "export type Rm = typeof fxRm;",
      "export function g(p: string, io: ReadIo = NODE_READ_IO): unknown {",
      '  return [FxR.removeSetAside(p), FxR["removeArrow"](p), fxRm?.(p), (removeArrow)(p), new Remover(), new FxR.Remover(), trashStaged(p), io, FxR.NODE_READ_IO.a];',
      "}",
      "export const MAX_MS = Math.max(3, TRASH_TIMEOUT_MS) + Math.max(1, NODE_READ_IO.a);",
    ].join("\n")), []);
  });

  test("R2-5: a `data:` specifier is blind in any case and after spaces, imported, re-exported or loaded by import()", () => {
    const DATA = /a `data:` module, whose code is in its specifier/;
    expectBlind("R2-L5b, an upper-case static import", 'import "DATA:text/javascript,export default 1";\nexport const x = 1;\n', DATA);
    expectBlind("R2-L5a, an upper-case import()", 'export async function f() {\n  await import("DATA:text/javascript,export default 1");\n}\n', DATA);
    expectBlind("R2-L5c, a leading space", 'export async function f() {\n  await import(" data:text/javascript,export default 1");\n}\n', DATA);
    expectBlind("a mixed case re-export", 'export { x } from "Data:text/javascript,export const x = 1";\n', DATA);
    expectBlind("L1-14, export * from a data: module", 'export * from "data:text/javascript,export const x = 1";\n', DATA);
  });

  test("R2-6: a `constructor` member written by name is blind, through brackets too (L1-08)", () => {
    expectBlind("L1-08, a quoted constructor member", 'export const F = (() => 0)["constructor"];\n', /a `constructor` member, which reaches the `Function` constructor/);
  });

  test("R2-7: an undeclared `global` is globalThis, for `process`, its loaders and a computed read", () => {
    expectBlind("R2-L3, a computed member off `global`", fn('  (global as any)[["ev", "al"].join("")]("1");'), /`global` held, passed or read by a computed name/);
    expectBlind("`global` held", fn("  const g: any = global;\n  void g;"), /`global` held, passed or read by a computed name/);
    expectSignal("R2-S5, a computed member off `global.process`", fn(`${KILL}  global.process[name](pid, 9);`), /reads a member of `process` the gate cannot name/);
    expectSignal("R2-S6, `global.process` passed to Reflect.get", fn('  Reflect.get(global.process, "kill").call(global.process, pid, 9);'), /passes `process` to a function/);
    expectSignal("R2-S7, `global.process` passed to getOwnPropertyDescriptor", fn('  Object.getOwnPropertyDescriptor(global.process, "kill")?.value(pid, 9);'), /passes `process` to a function/);
    expectSignal("`global[\"process\"]` held", fn('  const q: any = global["process"];\n  void q;'), /holds `process` in another name/);
  });

  test("R2-7: a local `global` (as local-projection.ts has) or `globalThis` (L1-19) is an ordinary name, and so are `declare global` and `typeof global`", () => {
    clean(reach([
      "function newAggregate() { return { count: 0, process: 1 }; }",
      "export function f(pid: number): unknown {",
      "  const global = newAggregate();",
      "  global.count += 1;",
      '  const copy = { ...global, kill: global["process"] };',
      `${KILL}  void (global as any)[name];`,
      "  return [global, copy, global.process, pid];",
      "}",
      "",
    ].join("\n")));
    clean(reach("const globalThis = { x: 1 };\nexport const y = globalThis;\n"));
    clean(reach('declare global {\n  interface FxGlobal { a: number }\n}\nexport const has = typeof global !== "undefined" && typeof global.setTimeout === "function";\n'));
  });

  test("R2-8: `process.execve`, by any reading of `process` or imported by name, and `node:cluster` in any form are blind wherever they are", () => {
    const EXECVE = /`process\.execve`, which replaces this process with a program rule C does not read/;
    const CLUSTER = /`node:cluster`, which forks a module the walk does not follow/;
    expectBlind("R2-L10, execve off process", fn('  (process as any).execve("/bin/rm", ["/bin/rm", "-rf", p], process.env);'), EXECVE);
    expectBlind("execve off `global.process`", fn('  (global.process as any).execve("/bin/ls", ["/bin/ls"]);'), EXECVE);
    expectBlind("execve imported by name", fn('  execve("/bin/ls", ["/bin/ls"]);', '// @ts-expect-error execve is not typed in every @types/node\nimport { execve } from "node:process";\n'), EXECVE);
    expectBlind("R2-L11, cluster forks a script", 'import cluster from "node:cluster";\nexport function f(script: string) {\n  cluster.setupPrimary({ exec: script });\n  cluster.fork();\n}\n', CLUSTER);
    expectBlind("cluster's fork imported by name", 'import { fork } from "cluster";\nexport const w = () => fork();\n', CLUSTER);
    expectBlind("cluster loaded by import()", 'export async function f() {\n  return (await import("node:cluster")).default.fork();\n}\n', CLUSTER);
    expectBlind("cluster re-exported", 'export { default as cluster } from "node:cluster";\n', CLUSTER);
  });
});

describe("re-check of 626295a5: a test that tells each of the round's surviving mutants apart", () => {
  const reach = (code) => tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx-a.ts";\n`, "fx-a.ts": code });
  const KILL = '  const name = ["ki", "ll"].join("") as "kill";\n';

  test("F2-07: `process` assigned to a `let`, then read by a built name, is a signal finding", () => {
    const result = run(reach(`export function f(pid: number) {\n${KILL}  let p: NodeJS.Process;\n  p = process;\n  p[name](pid, 9);\n}\n`));
    assert.ok(result.undeclared.some((key) => key.startsWith("signal::fx-a.ts::")), result.undeclared.join(" | "));
    assert.match(result.details, /holds `process` in another name/);
  });

  test("F3-04 and F3-08: a write with flag `w`, or a copy with a mode held in any name, does not make what it writes", () => {
    for (const [label, code] of [
      ["F3-04", 'import { unlinkSync, writeFileSync } from "node:fs";\nexport function f(p: string) {\n  writeFileSync(p, "x", { flag: "w" });\n  unlinkSync(p);\n}\n'],
      ["F3-08", 'import { copyFileSync, unlinkSync } from "node:fs";\nexport function f(a: string, b: string, mode: number) {\n  copyFileSync(a, b, mode);\n  unlinkSync(b);\n}\n'],
    ]) {
      const result = run(tree({ "cli.ts": code }));
      assert.equal(result.undeclared.filter((key) => key.startsWith("removal::cli.ts::f::unlinkSync(")).length, 1, `${label}: ${result.undeclared.join(" | ")}`);
    }
  });

  test("L1-07: node:module held whole is one reach-blind finding", () => {
    const result = run(reach('import * as m from "node:module";\nexport const x = m;\n'));
    assert.equal(result.undeclared.filter((key) => key.startsWith("reach-blind::fx-a.ts::")).length, 1, result.undeclared.join(" | "));
    assert.match(result.details, /`node:module` held whole, which the walk does not follow/);
  });
});

describe("re-check of ff75ec7e, R3-1: process's loaders, `execve` and `_kill` taken off `process` by destructuring", () => {
  const reach = (code) => tree({ "daemon.ts": `${BASE["daemon.ts"]}import "./fx-a.ts";\n`, "fx-a.ts": code });
  const fn = (body, imports = "") => `${imports}export function f(pid: number, holder: any, file: string, p: string): unknown {\n${body}\n  return undefined;\n}\n`;
  const DETAIL = {
    binding: /`process\.binding`, which loads an internal module the walk does not follow/,
    _linkedBinding: /`process\._linkedBinding`, which loads an internal module the walk does not follow/,
    dlopen: /`process\.dlopen`, which loads a native module the walk does not read/,
    execve: /`process\.execve`, which replaces this process with a program rule C does not read/,
  };
  const blindKeys = (result, kind, file) => result.undeclared.filter((key) => key.startsWith(`${kind}::${file}::`));

  test("V3-d and V8-f: `binding` or `execve` destructured off `process` outside the daemons' reach is a load-blind finding", () => {
    const cases = [
      ["V3-d", "fx-b.ts", 'export function f(p: string) {\n  const { binding } = process as any;\n  binding("fs").unlink(p);\n}\n', DETAIL.binding],
      ["V8-f", "fx-c.ts", 'export function f(p: string) {\n  const { execve } = process as any;\n  execve("/bin/rm", ["/bin/rm", "-rf", p], process.env);\n}\n', DETAIL.execve],
    ];
    for (const [label, file, code, detail] of cases) {
      const result = run(tree({ [file]: code }));
      assert.equal(blindKeys(result, "load-blind", file).length, 1, `${label}: ${result.undeclared.join(" | ")}`);
      assert.match(result.details, detail, label);
    }
  });

  test("each loader, under any key the gate reads, declared, assigned or a parameter's default, off any reading of `process`, is blind in the reach and outside it", () => {
    const cases = [
      ["`_linkedBinding` renamed", '  const { _linkedBinding: lb } = process as any;\n  lb("fs");', "", "_linkedBinding"],
      ["a quoted `dlopen` key", '  const { "dlopen": open } = process as any;\n  open({ exports: {} }, file);', "", "dlopen"],
      ["a computed literal `execve` key", '  const { ["execve"]: run } = process as any;\n  run("/bin/ls", ["/bin/ls"]);', "", "execve"],
      ["assigned", '  let run: any;\n  ({ execve: run } = process as any);\n  run("/bin/ls", ["/bin/ls"]);', "", "execve"],
      ["a parameter's default", '  const g = ({ dlopen }: any = process) => dlopen({ exports: {} }, file);\n  g();', "", "dlopen"],
      ["off node:process's default", '  const { binding } = P as any;\n  binding("fs");', 'import P from "node:process";\n', "binding"],
      ["off `globalThis.process`", '  const { binding } = globalThis.process as any;\n  binding("fs");', "", "binding"],
    ];
    for (const [label, body, imports, loader] of cases) {
      const code = fn(body, imports);
      const inside = run(reach(code));
      assert.equal(blindKeys(inside, "reach-blind", "fx-a.ts").length, 1, `${label}, in the reach: ${inside.undeclared.join(" | ")}`);
      assert.match(inside.details, DETAIL[loader], `${label}, in the reach`);
      const outside = run(tree({ "cli.ts": code }));
      assert.equal(blindKeys(outside, "load-blind", "cli.ts").length, 1, `${label}, outside the reach: ${outside.undeclared.join(" | ")}`);
      assert.match(outside.details, DETAIL[loader], `${label}, outside the reach`);
    }
  });

  test("`_kill` destructured off `process` is read as `process._kill` is: a signal finding naming it in the reach, and none outside it", () => {
    const member = fn("  (process as any)._kill(pid, 9);");
    const taken = fn("  const { _kill } = process as any;\n  _kill(pid, 9);");
    for (const code of [member, taken]) {
      const inside = run(reach(code));
      assert.ok(blindKeys(inside, "signal", "fx-a.ts").length > 0, inside.undeclared.join(" | "));
      assert.match(inside.details, /`_kill`/);
      assert.deepEqual(run(tree({ "cli.ts": code })).undeclared, [], "rule A reads signals only in the reach");
    }
    assert.match(run(reach(taken)).details, /takes `_kill` by destructuring/);
  });

  test("controls: a key off a value that is not `process`, nested under another member, or not a loader is not blind", () => {
    const cases = [
      ["off a parameter", '  const { execve } = holder;\n  execve("/bin/ls", ["/bin/ls"]);'],
      ["assigned from a parameter", '  let run: any;\n  ({ execve: run } = holder);\n  run("/bin/ls", ["/bin/ls"]);'],
      ["nested under another member of process", '  const { a: { binding } } = process as any;\n  binding("fs");'],
      ["`env` and `argv`", "  const { env, argv } = process;\n  return [env, argv];"],
      ["a local named process", '  const process = { execve: (s: string) => s };\n  const { execve } = process;\n  execve("/bin/ls");'],
      ["a member read off a local named process", '  const process = { execve: (s: string) => s };\n  process.execve("/bin/ls");'],
    ];
    for (const [label, body] of cases) {
      const outside = run(tree({ "cli.ts": fn(body) }));
      assert.deepEqual(blindKeys(outside, "load-blind", "cli.ts"), [], label);
      const inside = run(reach(fn(body)));
      assert.deepEqual(blindKeys(inside, "reach-blind", "fx-a.ts"), [], label);
    }
  });
});

describe("the git rule", () => {
  // The command goes through a const, so `check-isolated-git`'s text scan does not read this file as spawning git.
  const spawner = (name) => `import { spawnSync } from "node:child_process";\nconst GIT = "git";\nexport function ${name}(args: string[]) {\n  return spawnSync(GIT, args);\n}\n`;

  test("the git spawners are exactly the declared set", () => {
    const declared = [{ file: "git/runner.ts", function: "git", why: "a fixture" }];
    clean(tree({ "git/runner.ts": spawner("git") }, { gitSpawners: declared }));
    const sixth = run(tree({ "git/runner.ts": spawner("git"), "other.ts": spawner("mine") }, { gitSpawners: declared }));
    assert.match(sixth.problems.join("\n"), /other\.ts:4 \(mine\) spawns git and is not a declared git spawner/);
    const gone = run(tree({}, { gitSpawners: declared }));
    assert.deepEqual(gone.problems, ["declared git spawner git/runner.ts git spawns no git, remove it"]);
  });

  test("a runner-only module spawning git passes, and a daemon-reached module under src/actions fails", () => {
    const files = {
      "actions/runner.ts": 'import "./owner.ts";\n',
      "actions/owner.ts": spawner("ownerGit"),
    };
    const runnerOnly = clean(tree(files));
    assert.deepEqual(runnerOnly.runnerSet, ["actions/owner.ts", "actions/runner.ts"]);
    const reached = run(tree({ ...files, "actions/request.ts": 'import "./owner.ts";\n' }));
    assert.match(reached.problems.join("\n"), /actions\/owner\.ts:4 \(ownerGit\) spawns git and is not a declared git spawner/);
  });

  test("a destructive subcommand in any array literal fails, and the read-only ones pass", () => {
    const parse = (text) => ts.createSourceFile("x.ts", `const x = ${text};`, ts.ScriptTarget.Latest, true).statements[0].declarationList.declarations[0].initializer.elements;
    for (const text of ['["clean", "-fdx"]', '["worktree", "remove", p]', '["reset", "--hard"]', '["branch", "-D", b]', '["stash", "drop"]', '["worktree", sub]', '["-c", "core.quotePath=false", "checkout", "x"]', '["--no-optional-locks", "gc"]']) {
      assert.notEqual(destructiveGitArray(parse(text)), null, text);
    }
    for (const text of ['["worktree", "list"]', '["branch", "-a"]', '["reset"]', '["-c", "core.quotePath=false", "status"]', '["rev-parse", "HEAD"]', "[]", "[a, \"clean\"]"]) {
      assert.equal(destructiveGitArray(parse(text)), null, text);
    }
    const result = run(tree({ "cli.ts": 'export const args = ["worktree", "remove", "--force"];\n' }));
    assert.deepEqual(result.undeclared, ['git::cli.ts::<module>::["worktree", "remove", "--force"]']);
  });
});

describe("the acceptance file", () => {
  test("a missing file or a missing git spawner list fails", () => {
    const root = tree();
    rmSync(join(root, ACCEPTANCE_PATH));
    assert.match(run(root).problems.join("\n"), /is missing/);
    assert.match(run(tree({}, { raw: { schemaVersion: 1, entries: [] } })).problems.join("\n"), /has no gitSpawners list/);
  });
});
