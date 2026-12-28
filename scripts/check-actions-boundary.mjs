#!/usr/bin/env node

/**
 * check-actions-boundary.mjs: does code the daemons reach signal, or any
 * collector code outside the action runner remove or run a removing command,
 * in the plain forms this gate reads? (ADR 011 decision 11, "Boundary check".)
 *
 * WHY THIS IS A GATE. Seorak observes and does not control (ADR 008). The one
 * place it acts on the developer's machine is the runner in `src/actions`,
 * which takes an approved request from its inbox and checks every member again
 * at the moment of action. That promise is only as good as the claim that
 * nothing else can act: that the daemons, which run all day with no one
 * watching, never reach the runner, never signal a process they did not spawn,
 * and that no other collector module removes a path it did not make or runs a
 * command that removes. A reviewer cannot hold that across every change. This
 * gate holds its plain forms, each named in the rules below, as a tripwire and
 * not a proof: the forms it cannot see are named by class after the rules,
 * in a list that is not exhaustive, and each needs a code change that review
 * has to catch.
 *
 * WHAT IS READ. Rule A walks from the daemons' roots through every module they
 * import in the forms it names. Rules B and C and the git rule read every
 * module file (`.ts`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`, not a
 * declaration file) under `packages/collector/src`, `packages/collector/sdk`,
 * which ships in the npm package, and `packages/types/src`, read only. A
 * symbolic link under them is not followed, and is a problem of its own.
 * Nothing else is read for them, and not `node_modules` (npm packages and
 * `node:` builtins are leaves).
 *
 * THE PUBLISH BUILD'S ALIASES. The collector's publish build
 * (`packages/collector/scripts/build-package.mjs`) bundles its bins with
 * esbuild, which reads, for each file it bundles, the nearest `tsconfig.json`
 * or `jsconfig.json` and what that extends, and resolves an import by its
 * `compilerOptions.paths` and `baseUrl`. Rule A reads such a name as a
 * package and does not follow it, while the bundle would hold what it names.
 * So every such config under `packages/collector` (not `node_modules` or
 * `dist`), the nearest one above the package, up to the repository root, when
 * the package has none of its own, and each relative `extends` they name are
 * read: one that sets `paths` or `baseUrl`, cannot be read, or extends a
 * package or a missing file is a problem.
 *
 * ---------------------------------------------------------------------------
 * THE THREE RULES
 * ---------------------------------------------------------------------------
 *
 * RULE A, WHAT THE DAEMONS REACH. From `daemon.ts`, `machine-daemon.ts` and the
 * local projection worker (`local-projection-worker.ts`, declared because the
 * daemon starts it as a Worker by a path it builds, not by an import), the
 * walk follows every static `import` and `export ... from` except
 * `import type` and `export type`, every `import()` of a string literal, and
 * `@seorak/types`, which it resolves to `packages/types/src` and walks too.
 * `import { type X }` is an edge: under Node's type stripping it leaves
 * `import {} from`, which still loads the module. A non-literal `import()`, a
 * call of a function named `require`, an `import = require()`, a relative
 * specifier that resolves to no file, a `#` subpath import, and each use of a
 * `Worker`, `createRequire`, `getBuiltinModule` or `registerHooks` (by its
 * name, as imported, or as a member) are findings, since the walk cannot see
 * past them. So is code built from a string, or a load redirected or made
 * past the walk: `eval` and the `Function` constructor (by name or as a
 * member), a `constructor` member written by name (`.constructor` or
 * `["constructor"]`), `node:vm` or `node:cluster` (which forks a module)
 * imported in any form, any
 * member of `node:module` but `builtinModules` and `isBuiltin` (imported by
 * name, or read off the module held whole: `register`, `Module`, `_load`,
 * `_resolveFilename` and the rest), an `import()` of `node:module`, a
 * `data:` specifier in any case and after spaces, `process.binding`,
 * `process._linkedBinding`, `process.dlopen` and `process.execve` (each
 * read off `process` as defined below, as a member or taken by destructuring
 * under a key the gate reads, or imported by name from `node:process`),
 * and Node's global object (`globalThis` or `global`, where no scope
 * declares that name) used other than to read a member by a name the gate
 * reads. A
 * specifier resolves to the file it loads: through every symbolic link, each
 * segment spelled as its folder lists it, so a case variant or a link to a
 * folder is the module it names. It fails if the walk reaches
 * `actions/runner.ts` or `actions/remove.ts` (printing the import chain), or
 * if any reached module calls `process.kill`, or a `kill` imported from
 * `node:process`, with any second argument but the literal 0 (a liveness
 * probe, which sends none), calls any `.kill(` method, reads `kill` any other
 * way (through brackets, held, `.call`, `.bind` or passed on), takes `kill`
 * or `_kill` by destructuring anywhere (a declaration, a parameter, an
 * assignment, nested, off any value, under a plain, quoted or computed
 * literal key), takes any member by destructuring under a computed key it
 * cannot read, reads `_kill` in any form (an import of it from
 * `node:process` included), reads
 * `process.abort`, reads a member of `process` by a name it cannot read, or
 * uses `process` other than to read a member of it: held in another name,
 * destructured, passed to any function (`Reflect.get` and the rest), spread,
 * returned, or put in a value. `process` is the global (not a local of that
 * name), the global object's `process` member by a name the gate reads
 * (`globalThis.process`, `global["process"]`), or an import of
 * `node:process` as a whole (the default, `{ default as x }`, or a
 * namespace, whose `default` is `process` too); a member named `process` in
 * a type, an enum or an accessor is not it. A declared signal site passes: today
 * one, the `process.kill` in `killGroup` in `resources/platform/exec.ts`. Its
 * entry lists its function's callers in `callers`, each keyed by its
 * function, its text and how each local name its arguments read is declared,
 * and a caller not listed, a listed caller gone, or a function exported, held,
 * or not one whose callers the gate can list (a method) fails. Only
 * runCapture may add to that module's `liveGroups`, the set
 * killLiveToolGroups signals on exit: an `.add(` on it outside runCapture, any
 * other use of it but a delete, a test, a count, a clear or a `for ... of`, or
 * exporting it, is a problem. `REACH_FLOOR`
 * fails if the walk stops reaching one of the modules it names, so a refactor
 * that cuts the walk off from one of them cannot pass as clean.
 *
 * RULE B, REMOVAL ON A PATH. In every module read outside the runner's, a call
 * to a removal API (`rm`, `rmdir`, `unlink`, `rename`, `truncate`,
 * `ftruncate`, each with its Sync form) imported statically from `node:fs` or
 * `node:fs/promises`, with or without `node:` (by name, renamed, as the
 * default, by `{ default as x }` or a namespace, a namespace's `default`
 * read as the namespace, or as `promises` off `node:fs`), and any
 * `.truncate(` method that is no such API (a
 * FileHandle's, say), passes only when its paths were made here, or an entry
 * declares it.
 *
 *   Made here. Every path the call removes (both of a rename's; a `.truncate(`
 *   method's handle) was named, by the same expression text, earlier in the
 *   same function (of any kind: a callback is not its caller) by a call that
 *   created it exclusively, so that it did not exist before: `open` with a
 *   literal flag holding `x`; `writeFile` with such a flag in an options
 *   object read whole (literalOptions: every property a plain or string key
 *   with a literal value, and no shorthand, computed key, spread or method);
 *   `mkdir` with no options, a literal mode, or such an object without
 *   `recursive` or with `recursive: false`; `copyFile` with COPYFILE_EXCL as
 *   its whole third argument (the name, or a member of plain names ending in
 *   it, never in a conditional or an expression); the value `mkdtemp`
 *   returned; or the destination of a rename whose source was made so. A
 *   `link`'s or `symlink`'s destination is never made: its name did not
 *   exist, but a truncate through it reaches the file it links to. A path that
 *   reads a `let`, `var` or parameter given another value anywhere does not
 *   count.
 *
 *   Replace. A rename whose source was made here (the atomic write) fails
 *   unless an entry declares its destination as a Seorak path; its finding
 *   says so.
 *
 * Outside the runner's set, a module that imports `actions/remove.ts` or
 * `actions/trash.ts` (RUNNER_REMOVALS, any form but a type import) fails:
 * the runner's own removal is for the runner. No module, the runner's own and
 * those two included, may pass it on, and each of these is a problem, outside
 * any entry (runnerReexports). A re-export of a binding of theirs, a constant
 * included: an `export ... from` one of them (a type alone excepted), or a
 * binding imported from one, or a `const` holding such a binding, named in
 * `export { }`, as the default, or passed on as a value in an exported
 * variable's initializer or the default's expression (the value itself, an
 * object's or array's member, an arrow's result, a branch of `?:`, `??`,
 * `||` or `&&`). A function of theirs (exportedFunctions: a function
 * declaration, a class, or a variable holding an arrow, a function or class
 * expression or the name of one, exported where it is declared or in
 * `export { }`), imported by name or read off a namespace of theirs, or
 * their default, whatever it is, used anywhere but as a call's callee
 * (`f(...)`, `new F()`, `ns.f(...)`, through parentheses, `as`,
 * `satisfies` and `!`): held in a name,
 * put in an object, an array or a class field, passed (to `Object.freeze`,
 * say), bound, or read for a member (`f.length`). A namespace of theirs used
 * other than to read a member by a name the gate reads: held, destructured,
 * passed, or read by a computed name. And an `import()` of either module.
 * And `node:fs`,
 * `node:fs/promises` or `node:child_process` reached other than statically
 * is a finding (`load-blind`): a dynamic `import()` of one, a re-export of
 * one, and outside the daemons' reach every form rule A reports as one the
 * walk cannot see past (a `require`, `createRequire`, `getBuiltinModule`, a
 * `Worker`, a non-literal `import()`, and the rest of that list,
 * `process.execve` and a `constructor` member included; not its signal
 * reads). So ordinary code such as `value.constructor === Object`, or
 * `globalThis` passed whole, needs an entry in any module but the runner's.
 *
 * A removal binding used anywhere but as a callee (`const del = unlinkSync`, a
 * default parameter, a re-export) is a finding, since what it is later called
 * on cannot be seen, and its key names its use: as the default of a
 * parameter, as the value of a variable, or passed to a function as a
 * parameter (each by name), or, for a use the gate cannot follow, why. So an
 * entry vouches for that use, and moving the
 * binding to another stales it. A binding called through parentheses or on
 * the right of `??` is a call, checked as a direct one is. The binding is
 * then followed (followEscapes): a name that takes it as a parameter's
 * default or a variable's value (`x ?? binding` too) holds it in that
 * function (the module, for a module-level variable; an exported one is also
 * a finding). Passed as an argument, its callee is resolved by scope and
 * followed only into a function declaration, or a `const` holding an arrow
 * or a function expression, whose name the module assigns nowhere and which
 * does not read `arguments`, with no spread argument before the binding: the
 * parameter at its position (a `this` parameter is not one) then holds it,
 * followed on from there, each name in a scope once. A call through a name
 * that holds it, bare, in parentheses or on the right of `??`, is checked as a
 * direct call is, so the entry for the escape that gave the name vouches for
 * the binding, not for what is called through that name. Any other use of a
 * name that holds it is a finding of its own, keyed by the name and why,
 * unless declared: assigned, passed to a function from another module, to a
 * callee the gate cannot resolve or will not follow (above), or where no
 * plain parameter takes it, put in an object or an array, spread, returned,
 * exported, or used any other way (a non-null, comma or `as` call, `.call`,
 * `.bind`, destructuring). A parameter two different bindings reach holds the
 * first, and passing the second is such a finding. What this following does
 * not see is named below.
 *
 * RULE C, SPAWNS. In every module read outside the runner's, a call to
 * `spawn`, `spawnSync`, `execFile`, `execFileSync` (`node:child_process`) or
 * `runCapture` (`resources/platform/exec.ts`, whose own inner `spawn` runs
 * what its callers pass, so only its options are checked there), imported by
 * name (renamed too), as a namespace (`node:child_process`, and runCapture's
 * module; a namespace's `default` is read as the namespace), or as the
 * default (`node:child_process`), each with or without `node:`, fails when
 * any value its command can hold cannot be resolved, holds a `/` and is not
 * absolute (a relative path, which resolves against its working directory,
 * whatever tool it names), is on FORBIDDEN_COMMANDS (a removing command, a shell or script runner, a
 * signal command, or `launchctl`) or LAUNCHERS (a command that runs what it
 * is given), or, for a program spawn (PROGRAM_SPAWNS: all but `exec`,
 * `execSync` and `fork`), is not on READ_ONLY_TOOLS, the tools that only
 * read whatever their arguments. Each is compared by toolName: the basename
 * lowercased, a Windows program suffix dropped. `launchctl` also fails when
 * its first argument launches what it is given (`asuser`, `bsexec`,
 * `submit`) or cannot be read. It fails when its options
 * set `shell` under a key the gate reads (plain, quoted, or a computed
 * literal) or are not an object literal it can read, or when its arguments
 * are not an array it can read (an array literal, or a name declared or
 * typed as an array). A command's values are read through its scope: a
 * string literal; both sides of `??`, `||` and `&&`; both arms of a
 * conditional; a `const`'s value; a `let`'s value and every assignment to
 * it; and a parameter's default, the parameter itself unresolved. `exec`,
 * `execSync` and `fork` always fail: the first two always run a shell, and
 * fork runs a script. `process.execve` and `node:cluster` are not read as
 * spawns: rule A's list makes each a finding wherever it is. An escaped spawn binding fails as rule B's does, is
 * followed as rule B's is, and a call through a name that holds it is checked
 * as a direct call is, failing unless that call has an entry of its own. Each
 * allowance is declared. A spawn that passes by READ_ONLY_TOOLS alone and
 * names its command by an absolute path that resolves, on the machine running
 * the gate, to a tool not on the list is a problem, outside any key, so keys
 * do not vary by machine. A module that re-exports runCapture is a finding
 * (`load-blind`).
 *
 * SCRIPTS. An allowance whose call can run a command whose script the gate
 * reads (`osascript`, SCANNED_RUNNERS) fails unless it carries `script`,
 * which names a file and a symbol, and each of its calls must pass that
 * symbol, once, at `-e`, in an array literal whose leading options are only
 * `-e` and `-l` with a literal language. The gate reads the symbol's text as
 * it runs (cooked, or raw under `String.raw`, following `${CONST}` and
 * `${fn.toString()}` into the module and its imports) and fails if it holds a
 * word on SCRIPT_FORBIDDEN or anything its language's allowlist does not
 * take. AppleScript's is line by line: `on run argv`, `end run`, and
 * `display notification` with a title, subtitle and sound name, each an item
 * of argv or a plain string. JavaScript for Automation's is read from the
 * parsed script: `ObjC` only as `import` and `bindFunction`, with the
 * frameworks and C functions the entry lists; `$` only as `$.Name` for a
 * bound C function (called, never held) or a class the entry lists, or as the
 * bridge `$(value)`, every member read straight off one a selector the entry
 * lists; the C function `open` only with flags that read as numbers that do
 * not write; and no `eval`, `Function`, `Application`, `Library`,
 * `Automation`, `Path`, `Ref`, `globalThis` or `constructor`.
 *
 * GIT. The functions in the files read that spawn `git` (a command whose
 * toolName is `git`) are the set named in the acceptance file's
 * `gitSpawners`: a function outside that set that spawns git fails, and so
 * does a named spawner that no longer does. Any array literal whose
 * subcommand (after leading `-c x`, `-C x` and `--option`s) is on
 * DESTRUCTIVE_GIT, or is a destructive `reset`, `worktree` or `branch` form,
 * fails (see `destructiveGitArray`). And every git vector is held to
 * GIT_READ_ONLY: each spawn of git, and each call of a function whose spawn
 * passes on one of its parameters as the vector (or as its last spread), is
 * read as global options, a subcommand, and that subcommand's flags and
 * operands. Global options are only GIT_GLOBAL_FLAGS, GIT_GLOBAL_PREFIXES,
 * `-C` with a value, and `-c` with a value on GIT_CONFIGS; the subcommand is
 * a literal on GIT_READ_ONLY, with only the flags listed for it (a flag built
 * on a literal head, `--since=${n}`, read by that head), no more operands
 * than it takes, and any flag or first operand it needs. A vector is read
 * through `const`s, both arms of a conditional, and spreads of either; any
 * other part (a parameter the call passes on, a name it does not follow, a
 * spread argument, a call's result) is a `git-args` finding, and so is a
 * spawner's vector that puts anything but listed global options before what
 * its callers pass. A spawner used other than by a call (held, passed, or
 * through a namespace other than `ns.name(...)`) or re-exported (in its own
 * module, under another name) is a finding too. A `git-args` key is the
 * call's text and its reasons, sorted. A `git-args` entry that carries
 * `callers` holds the function its site is in to them, as a signal entry is
 * (today guardedContent's, called only by runGit); `callers` on an entry of
 * any kind but those two is a problem, since nothing would check it.
 *
 * THE RUNNER'S MODULES ARE DERIVED, NEVER LISTED. They are the files under
 * `src/actions` that `actions/runner.ts` reaches and the daemons do not. Rules
 * B and C and the git rule do not apply to them, in the same way. Nothing the
 * walk sees a daemon reach is in the set, and rule A is anchored on the two
 * declared modules, so the exemption cannot hide a path from the daemons to the
 * runner that rule A's walk sees. The daemons are kept from the runner's
 * modules, and every other module from RUNNER_REMOVALS (see rule B). A tree
 * without `actions/runner.ts` has an empty set.
 *
 * An entry is keyed by file, enclosing function and the call's text with
 * whitespace collapsed, never by line, so a line shift changes nothing. A
 * spawn's is its callee, its command's text and its reasons, sorted, and a
 * command with more than one value and a reason lists every value: so adding
 * `shell` as the gate reads it, or changing or adding a value its command can
 * hold, stales the entry, and a comment or another option does not. A
 * removal's also names, for each local name its paths read, that name's
 * declaration in the function (`name = value`, `name of list` for a loop,
 * and each assignment to a `let`), so changing how one is built stales it.
 * Its `count` is how many sites the key covers; a different number, more or
 * fewer, fails.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT CANNOT SEE, BY CLASS
 * ---------------------------------------------------------------------------
 *
 * The gate does not report a form in these classes, or, where an entry
 * already covers the site, does not tell it apart from what the entry
 * declared. The list is not exhaustive.
 *
 * Code it does not read: a file under none of the three folders, a file with
 * another extension, and what a symbolic link points at (the link itself is a
 * problem). Of the publish build, only the configs named above: not the
 * options build-package.mjs passes esbuild, not a config above the package
 * once the package has one of its own, not a config whose name differs from
 * `tsconfig.json` or `jsconfig.json` only in case (`TSConfig.json`, which
 * esbuild resolves on a case-insensitive file system), and not one under any
 * folder named `dist`, at any depth.
 *
 * Modules loaded another way than rule A follows: a loader reached under a
 * name the gate does not read as one, such as one held by another module and
 * passed in, or re-exported by a local module (`export { Module } from
 * "node:module"`, `export * as m from "node:module"`) and used where it is
 * imported, or taken by a name built at run time off what an `import()` of
 * its module answers (`const threads = await import("node:worker_threads");
 * new threads[name](url)`); a `file:`
 * URL or an absolute path as a specifier, which is read as a leaf and not
 * followed; `node:inspector`, `node:test` and `node:repl`, each of which
 * runs code or a module it is given; a `constructor` reached other than by
 * its written name (a key built at run time, `Reflect.get(fn,
 * "constructor")`, a property descriptor), so the `Function` constructor
 * reached that way is not seen; process's loaders read off a value that is
 * not `process` as the gate reads it (`const p = process; p.binding("fs")`
 * outside the daemons' reach, where holding `process` is not read), or off
 * `process` by a name it cannot read (`process[name]`, `const { [name]: b }
 * = process`) outside the daemons' reach, where neither is read; and any
 * way to run code or load a module that the lists in rule A do not name.
 *
 * Signals sent another way than rule A reads: anything outside the daemons'
 * reach (rule A reads signals only in it, so a CLI module such as
 * `launchd.ts` is not read for them); a spawned command that signals but is
 * not on FORBIDDEN_COMMANDS; and a member read by a computed name off a value
 * that is not `process` as the gate reads it (a function's result, a
 * parameter, a property), so `getProcess()[name](pid, 9)` is not seen. A
 * declared signal's callers are keyed by the local declarations their
 * arguments read, not by what a module-level collection they read holds or
 * what a function they call returns: what runCapture adds to `liveGroups` is
 * not read, only that runCapture is the one to add.
 *
 * Removal and spawn APIs reached another way than rules B and C read: an npm
 * package's remover or spawner (`rimraf`, a runtime dependency of neither
 * package today, but nothing stops one being added), a FileHandle held under
 * another name than the one `open` gave (a `.truncate(` on it is still read,
 * its handle not as made), an fs or child_process value passed in from a
 * module that holds it, a `ChildProcess` imported as a value and its own
 * `spawn` method, a binding of the runner's removal modules that
 * exportedFunctions does not read as a function (a constant, or a function
 * they make by a call, `export const x = make()`) passed on other than as
 * rule B reads a re-export (to a call whose result is exported, returned by
 * an exported function declaration, or held in a `let`, a `var` or an
 * object before it is exported), and a namespace's `default`, which is read
 * as the namespace only as `ns.default.name(...)`: parenthesised
 * (`(fs.default).rmSync`), through brackets (`fs.default["rmSync"]`) or held
 * (`const d = fs.default`), it is not read.
 *
 * Made here: it reads source order, not control flow, so an exclusive
 * creation that threw still counts as made. It compares expression text, not what the text names: a
 * block-scoped name that shadows the one made, a call (`pick()`) that
 * returns another path the second time, and an element (`paths[0]`)
 * re-pointed between the make and the removal each read as made. Writes are
 * not removals: `writeFile` over an existing path, and `copyFile` or `cp`
 * onto one, replace content and are left to review. COPYFILE_EXCL is matched
 * by its name, or a member of plain names ending in it, not as node:fs's
 * constant, so a local `const COPYFILE_EXCL = 0` counts. Options are read
 * from the literal, not from what it inherits, so an inherited `recursive`
 * (`Object.prototype.recursive = true`) is not seen.
 *
 * Commands: a bare name (`ps`) is resolved by PATH when it runs, which the
 * gate does not read (a `PATH` in the spawn's `env` included), and only an
 * absolute one is resolved on the machine running the gate. An absolute
 * command is compared by its toolName wherever it sits, so `/tmp/tools/ls`
 * passes as `ls`; its real path is checked only where it exists on the
 * machine running the gate. Inside
 * `resources/platform/exec.ts`, runCapture is a local function, not a bound
 * spawn API, so a function there that calls it passes its own callers'
 * commands unread. A listed read-only tool's arguments are not read (git's
 * are, above), and `launchctl`'s first argument is the only one read. A
 * command that is no program spawn's (`exec`, `fork`) fails whatever it
 * runs, so READ_ONLY_TOOLS is not compared for it. A command is read through
 * its declarations, not control flow, so a value a `let` is given where it
 * cannot reach the call still counts; and what a parameter or a property
 * holds (`deps.lsof`, `options.git`) is unresolved, so an entry for such a
 * site vouches for whatever its callers pass.
 *
 * Spawn options and keys: an arguments name declared or typed as an array is
 * trusted to hold strings, whatever they are. A spawn's key says nothing
 * about its arguments, so an entry for a launcher, `launchctl`, `defaults` or
 * `sysctl` site vouches for whatever arguments it passes (only
 * `launchctl`'s first is read), and a site whose command is a parameter or a
 * property keeps its key whatever its callers pass. A removal's key names the local
 * declarations its paths read, not how a function they call builds its value
 * or what a parameter holds.
 *
 * Scripts: `osascript` is the only scanned runner, compared by toolName, so
 * osascript behind a launcher is rule C's alone. The `-e` check reads the call's leading options up to the first
 * element that is not a literal starting with `-`; a later argument whose
 * value starts with `-` at run time is read by osascript as an option and not
 * by the gate. The JXA allowlist reads the script's shape, not what is done
 * with what it allows: a listed selector or bound C function other than
 * `open` is trusted with any arguments, a method called on a value a selector
 * returned (`data.subdataWithRange`) is not checked, and a value the script
 * builds at run time is not read: a top-level `this` and a member read by a
 * computed name are not refused, so `this["Applica" + "tion"]` reaches what
 * the allowlist names.
 *
 * Git: an operand the gate cannot read (a name, or a template or `+` with no
 * literal `-` head) is taken as an operand, though git reads one that starts
 * with `-` at run time as an option. Git behind a launcher (`xcrun git`) is
 * rule C's launcher finding, not a git vector. What git does on its own from
 * config, hooks, fsmonitor, textconv or an external diff is the spawners'
 * environment's to prevent, not this rule's, which reads argument vectors. An
 * entry for a vector the gate cannot read (resources/git.ts's `runGit`, which
 * checks its own at run time) vouches for whatever reaches it. A spawner
 * called through a name the gate does not resolve to it (a value passed in
 * from another module that holds it) is not found.
 *
 * Following an escaped binding: an escape's key names its use's kind and the
 * name or function it goes to, not what happens past a use the gate cannot
 * follow, so an entry for `spawnSync: it is put in an object` vouches for
 * every call made through that object. An unfollowed use's why names its
 * kind, not the function or object it reaches. A callee is resolved by its
 * declarations, not by control flow, and a name assigned anywhere in the
 * module is refused by its text, whatever scope the assignment is in. A local
 * binding that shadows an imported name, or the name an escaped binding is
 * given, is not told apart from it. These last two only add findings.
 */

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  exitCodeFor,
  formatAcceptanceSection,
  readAcceptance,
  reconcile,
  REPO_ROOT,
} from "./open-core-ownership.mjs";

export const CHECK_ID = "actions-boundary";
export const ACCEPTANCE_PATH = "docs/reference/actions-boundary-acceptance.json";
export const SOURCE_ROOT = "packages/collector/src";
export const TYPES_ROOT = "packages/types/src";
export const SDK_ROOT = "packages/collector/sdk";
/** The extensions read as modules, and the declaration files that are not. */
const MODULE_EXTENSIONS = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];
const DECLARATION_EXTENSIONS = [".d.ts", ".d.mts", ".d.cts"];
/** The runner's own removal: no module outside the runner's set may import these. */
const RUNNER_REMOVALS = Object.freeze(["actions/remove.ts", "actions/trash.ts"]);
const TYPES_PACKAGE = "@seorak/types";
/** The collector's package, and the publish build that bundles it with esbuild, which reads its tsconfig. */
const COLLECTOR_ROOT = "packages/collector";
const COLLECTOR_BUILD = "packages/collector/scripts/build-package.mjs";
/** The config files esbuild reads for a file it bundles: the nearest one, and what it extends. */
const CONFIG_NAMES = new Set(["tsconfig.json", "jsconfig.json"]);
/** Settings in such a config that make esbuild resolve an import by a name the gate does not follow. */
const ALIAS_OPTIONS = Object.freeze(["paths", "baseUrl"]);

/** Where the daemons' code starts. */
export const ROOTS = Object.freeze(["daemon.ts", "machine-daemon.ts", "local-projection-worker.ts"]);
/** The runner's action module: its entry and the module that removes. */
export const RUNNER_MODULES = Object.freeze(["actions/runner.ts", "actions/remove.ts"]);
const RUNNER_ENTRY = "actions/runner.ts";
const RUNNER_FOLDER = "actions/";
/** Modules the daemons must reach; a walk that stops reaching one has gone blind. */
export const REACH_FLOOR = Object.freeze([
  "local-projection-thread.ts",
  "resources/scanner.ts",
  "actions/request.ts",
  "resources/platform/exec.ts",
]);
/** The one declared spawner: its callers' commands are checked, not its inner spawn. */
const CAPTURE_MODULE = "resources/platform/exec.ts";
const CAPTURE_FUNCTION = "runCapture";
/** The capture module's set of live tool groups, which killLiveToolGroups signals: only runCapture adds to it. */
const LIVE_GROUPS = "liveGroups";
/** What may be done with LIVE_GROUPS besides runCapture's add: each takes groups away or reads them. */
const LIVE_GROUP_READS = new Set(["delete", "has", "size", "clear"]);

const FS_MODULES = new Set(["node:fs", "fs"]);
const FS_PROMISES_MODULES = new Set(["node:fs/promises", "fs/promises"]);
const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const PROCESS_MODULES = new Set(["node:process", "process"]);
const WORKER_MODULES = new Set(["node:worker_threads", "worker_threads"]);
const MODULE_MODULES = new Set(["node:module", "module"]);
/** What loads a module the walk cannot follow, by the name it is read as. */
const BLIND_LOADERS = new Map([
  ["Worker", "a `Worker`, which runs a module the walk does not follow"],
  ["createRequire", "`createRequire`, a `require` the walk does not follow"],
  ["getBuiltinModule", "`getBuiltinModule`, which returns modules the walk does not follow"],
  ["registerHooks", "`registerHooks`, which redirects what a module load resolves to"],
  ["eval", "`eval`, which runs code built from a string"],
  ["Function", "the `Function` constructor, which runs code built from a string"],
]);
/** A loader read only off `node:module`, since its name is a common one. */
const MODULE_REGISTER = "`module.register`, which redirects what a module load resolves to";
/** The members of `node:module` that neither load nor redirect a module; any other is blind. */
const MODULE_SAFE = new Set(["builtinModules", "isBuiltin"]);
const moduleMemberDetail = (member) => `\`${member}\` of \`node:module\`, which may load or redirect a module the walk does not follow`;
/** A member that reaches the `Function` constructor off any function. */
const CONSTRUCTOR_MEMBER = "a `constructor` member, which reaches the `Function` constructor";
/** Members of `process` that load what the walk cannot read. */
const PROCESS_LOADERS = new Map([
  ["binding", "`process.binding`, which loads an internal module the walk does not follow"],
  ["_linkedBinding", "`process._linkedBinding`, which loads an internal module the walk does not follow"],
  ["dlopen", "`process.dlopen`, which loads a native module the walk does not read"],
  ["execve", "`process.execve`, which replaces this process with a program rule C does not read"],
]);
const VM_MODULES = new Set(["node:vm", "vm"]);
const VM_DETAIL = "`node:vm`, which runs code built from a string";
const CLUSTER_MODULES = new Set(["node:cluster", "cluster"]);
const CLUSTER_DETAIL = "`node:cluster`, which forks a module the walk does not follow";
const DATA_DETAIL = "a `data:` module, whose code is in its specifier";
const globalDetail = (name) => `\`${name}\` held, passed or read by a computed name, which the walk does not follow`;
/** Node's global object, by a name the module does not declare. */
const GLOBAL_NAMES = new Set(["globalThis", "global"]);

/** The names a signal is sent through: `process.kill` and the binding it calls. */
const KILL_NAMES = new Set(["kill", "_kill"]);

const REMOVALS = new Set([
  "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync", "rename", "renameSync",
  "truncate", "truncateSync", "ftruncate", "ftruncateSync",
]);
const RENAMES = new Set(["rename", "renameSync"]);
const WRITE_MAKERS = new Set(["writeFile", "writeFileSync", "mkdir", "mkdirSync"]);
const OPEN_MAKERS = new Set(["open", "openSync"]);
const TEMP_MAKERS = new Set(["mkdtemp", "mkdtempSync"]);
const DESTINATION_MAKERS = new Set([
  "link", "linkSync", "symlink", "symlinkSync", "copyFile", "copyFileSync", "cp", "cpSync", "rename", "renameSync",
]);

const SPAWNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]);
const ALWAYS_SHELL = new Set(["exec", "execSync"]);
const FORBIDDEN_COMMANDS = new Map([
  ...["rm", "rmdir", "unlink", "srm", "shred", "trash", "mv", "find", "xargs", "rsync", "ditto", "tmutil", "diskutil"]
    .map((name) => [name, "a removing command"]),
  ...["sh", "bash", "zsh", "dash", "ksh", "fish", "env", "sudo", "doas", "osascript", "perl", "python", "python3", "ruby", "node", "cmd", "powershell", "pwsh"]
    .map((name) => [name, "a shell or script runner"]),
  ...["kill", "pkill", "killall"].map((name) => [name, "a signal command"]),
  ["launchctl", "a service manager, which signals and launches"],
]);

/** Words refused in the script an allowance's `script` names. A list of words,
 *  not an allowlist (see the header). `delete` is the AppleScript command, so
 *  a `.delete(` (a JavaScript Map's) is not it. JXA's `Application(` is
 *  refused; `Application.currentApplication()` is not, so `doShellScript` is
 *  refused on its own. */
export const SCRIPT_FORBIDDEN = Object.freeze([
  ["removeItemAtPath", /removeItemAtPath/],
  ["removeItemAtURL", /removeItemAtURL/],
  ["trashItemAtURL", /trashItemAtURL/],
  ["moveItemAt", /(?<![A-Za-z])moveItemAt(Path|URL)/],
  ["replaceItemAt", /replaceItemAt(Path|URL)/],
  ["doShellScript", /doShellScript/],
  ["do shell script", /do\s+shell\s+script/i],
  ["delete", /(?<![.\w$])delete\b/],
  ["Application(", /\bApplication\s*\(/],
  ["tell application", /\btell\s+application\b/i],
  ["truncateFile", /truncateFile/],
  ["fileHandleForWriting", /fileHandleForWriting/],
  ["fileHandleForUpdating", /fileHandleForUpdating/],
  ["writeToFile", /writeToFile/],
  ["writeToURL", /writeToURL/],
]);

/** The tools a spawn may run with no entry (S8): each only reads, whatever
 *  its arguments, so `sysctl` (which can write a value) and `defaults` are
 *  not on it. Git is on it for the git rule: it runs only from a declared
 *  spawner, its arguments held to GIT_READ_ONLY. Compared by toolName. */
const READ_ONLY_TOOLS = new Set(["ps", "lsof", "vm_stat", "sleep", "ls", "git"]);
/** Commands that run what they are given. */
const LAUNCHERS = new Set(["nohup", "nice", "caffeinate", "arch", "xcrun", "sandbox-exec", "script", "open", "xdg-open", "timeout", "gtimeout", "stdbuf", "time", "npx"]);
/** `launchctl` verbs that launch what they are given. */
const LAUNCHCTL_LAUNCHING = new Set(["asuser", "bsexec", "submit"]);
/** The spawn APIs whose first argument is a program, held to READ_ONLY_TOOLS. */
const PROGRAM_SPAWNS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", CAPTURE_FUNCTION]);

/** A command's tool name: its basename lowercased, a Windows program suffix dropped. */
function toolName(value) {
  return basename(value).toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/* Git argument vectors (S9). Every call of a function that spawns git, and its
 * own spawn, is read as a vector of global options, a subcommand, and that
 * subcommand's flags and operands, and each must be listed here. */
const GIT_CONFIGS = new Set(["core.quotePath=false", "core.fsmonitor=false", "core.attributesFile=/dev/null"]);
const GIT_GLOBAL_FLAGS = new Set(["--no-optional-locks", "--no-pager", "--literal-pathspecs"]);
const GIT_GLOBAL_PREFIXES = Object.freeze(["--attr-source="]);
/** Global options that take the next token as their value; refused, and their value skipped. */
const GIT_VALUED_GLOBALS = new Set(["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);
/** The read-only subcommands: their flags, flag prefixes, flags that take the
 *  next token as a value, the most operands they take, the flags they need one
 *  of, and a first operand they need. Anything else is refused. */
const GIT_READ_ONLY = new Map(Object.entries({
  "rev-parse": { flags: ["--is-inside-work-tree", "--show-toplevel", "--is-shallow-repository", "--verify", "--quiet", "--git-dir", "--git-common-dir", "--show-object-format"], prefixes: ["--path-format="] },
  "rev-list": { flags: ["--count", "--not", "--remotes"], prefixes: ["--max-parents="] },
  log: { flags: ["--no-merges", "--numstat", "--no-color", "-M", "--name-only"], prefixes: ["--since=", "--until=", "--pretty=format:", "--format=", "--max-parents="] },
  diff: { flags: ["--cached", "--numstat", "-z", "--text", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"], prefixes: ["-U", "--ignore-submodules="] },
  "cat-file": { flags: ["-e", "--batch"] },
  "check-attr": { flags: ["-z", "--stdin"] },
  "merge-base": { flags: ["--is-ancestor"] },
  branch: { flags: ["-a"], valued: ["--contains"], prefixes: ["--format="], operands: 0 },
  blame: { flags: ["--no-textconv", "--line-porcelain", "-M", "-C", "-w"] },
  "ls-files": { flags: ["--others", "--ignored", "--exclude-standard", "--directory", "--error-unmatch", "-v", "-s", "-z"] },
  "check-ignore": { flags: ["-q"] },
  "for-each-ref": { prefixes: ["--format="] },
  status: { flags: ["--porcelain", "--branch", "-z"], prefixes: ["--porcelain=", "--untracked-files=", "--ignore-submodules="] },
  "symbolic-ref": { flags: ["-q", "--quiet", "--short"], operands: 1 },
  config: { flags: ["--get", "--list", "-z"], requires: ["--get", "--list"], operands: 1 },
  remote: { operands: 0 },
  worktree: { flags: ["--porcelain", "-z"], first: "list", operands: 0 },
}));

const DESTRUCTIVE_GIT = new Set([
  "clean", "rm", "mv", "checkout", "restore", "switch", "stash", "gc", "prune", "filter-branch", "update-ref", "reflog",
]);
/** A destructive git array's finding kind (a name, so `check-isolated-git`'s
 *  text scan does not read this file as spawning the binary). */
const GIT_FINDING = "git";
const RESET_DESTRUCTIVE = new Set(["--hard", "--merge", "--keep"]);
const WORKTREE_DESTRUCTIVE = new Set(["remove", "prune", "move"]);
const BRANCH_DESTRUCTIVE = new Set(["-d", "-D", "--delete", "-m", "-M"]);

/* -------------------------------------------------------------------------- */
/* Reading                                                                    */
/* -------------------------------------------------------------------------- */

function parseModule(source, path) {
  const kind = /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, kind);
}

function collapse(text) {
  return text.replace(/\s+/g, " ").trim();
}

function posixPath(path) {
  return path.split(sep).join("/");
}

/** Every `.ts` file under a folder, as paths relative to it. */
/** Every module file under a folder (MODULE_EXTENSIONS, not a declaration file), and every symbolic link, which is not followed. */
function listSources(folder) {
  const files = [];
  const links = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink()) links.push(full);
      else if (entry.isDirectory()) visit(full);
      else if (entry.isFile() && MODULE_EXTENSIONS.some((extension) => entry.name.endsWith(extension)) && !DECLARATION_EXTENSIONS.some((extension) => entry.name.endsWith(extension))) files.push(full);
    }
  };
  if (existsSync(folder)) visit(folder);
  return { files: files.sort(), links: links.sort() };
}

/** The run in progress: its repository root, as on disk, and the folder listings read for it. */
let canonicalRun = null;

/** A path through every symbolic link, spelled as on disk (the native realpath), or itself if it names nothing. */
function canonicalRoot(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * The file a path names: through every symbolic link, and, below the
 * repository root, each segment spelled as its folder lists it. So a case
 * variant, or a link to a folder, is the module it loads, by the name the
 * walk of `src` gives it.
 */
function canonicalFile(path) {
  const real = canonicalRoot(path);
  if (canonicalRun === null) return real;
  const rest = relative(canonicalRun.root, real);
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest)) return real;
  let at = canonicalRun.root;
  for (const segment of rest.split(sep)) {
    let names = canonicalRun.listings.get(at);
    if (names === undefined) {
      try {
        names = readdirSync(at);
      } catch {
        names = [];
      }
      canonicalRun.listings.set(at, names);
    }
    const spelled = names.includes(segment) ? segment : (names.find((each) => each.toLowerCase() === segment.toLowerCase()) ?? segment);
    at = join(at, spelled);
  }
  return at;
}

function createReader(repositoryRoot) {
  const cache = new Map();
  return (absolute) => {
    let module = cache.get(absolute);
    if (module === undefined) {
      const text = readFileSync(absolute, "utf8");
      module = { absolute, text, tree: parseModule(text, absolute) };
      cache.set(absolute, module);
    }
    return module;
  };
}

/* -------------------------------------------------------------------------- */
/* Edges                                                                      */
/* -------------------------------------------------------------------------- */

function resolveRelative(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [base.replace(/\.js$/, ".ts"), `${base}.ts`, `${base}/index.ts`, base]) {
    if (candidate.endsWith(".ts") && existsSync(candidate)) return canonicalFile(candidate);
  }
  return null;
}

/** Where a specifier leads: a file, a leaf (null), or unresolved (undefined). */
function resolveSpecifier(repositoryRoot, fromFile, specifier) {
  if (specifier.startsWith(".")) return resolveRelative(fromFile, specifier) ?? undefined;
  if (specifier === TYPES_PACKAGE || specifier.startsWith(`${TYPES_PACKAGE}/`)) {
    const sub = specifier === TYPES_PACKAGE ? "index" : specifier.slice(TYPES_PACKAGE.length + 1);
    const file = resolve(repositoryRoot, TYPES_ROOT, `${sub}.ts`);
    return existsSync(file) ? canonicalFile(file) : undefined;
  }
  return null;
}

function stringValue(node) {
  if (node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node.text;
  return null;
}

/** What a specifier's module runs that the walk cannot follow, or null: `node:vm`, `node:cluster`, or a `data:` URL in any case and after spaces, as Node reads one. */
function blindSpecifier(specifier) {
  if (VM_MODULES.has(specifier)) return VM_DETAIL;
  if (CLUSTER_MODULES.has(specifier)) return CLUSTER_DETAIL;
  if (specifier.trim().toLowerCase().startsWith("data:")) return DATA_DETAIL;
  return null;
}

/** Whether an expression is Node's global object: `globalThis` or `global`, through parentheses and `as`, where no scope around it declares that name. */
function isGlobalObject(expression) {
  const node = unwrapExpression(expression);
  return ts.isIdentifier(node) && GLOBAL_NAMES.has(node.text) && nearestDeclarations(node, node.text).length === 0;
}

/**
 * How a module names `process`, for rule A's signal and loader reads: the
 * name `process`, the global object's `process` member by a name the gate
 * reads (`globalThis.process`, `global["process"]`), an import of
 * `node:process` as a whole (the default, `{ default as x }` or a namespace)
 * and a namespace's `default`, each through parentheses and `as`. Also its
 * other named imports of node:process, by local name.
 */
function processReading(module) {
  const names = new Set(["process"]);
  const namespaces = new Set();
  const named = new Map();
  for (const statement of module.tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !PROCESS_MODULES.has(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    if (clause.name !== undefined) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
      names.add(bindings.name.text);
      namespaces.add(bindings.name.text);
    }
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (element.isTypeOnly) continue;
        const imported = (element.propertyName ?? element.name).text;
        if (imported === "default") names.add(element.name.text);
        else named.set(element.name.text, { imported, element });
      }
    }
  }
  const isProcess = (expression) => {
    const node = unwrapExpression(expression);
    // The global (not a local of that name) or an import of node:process.
    if (ts.isIdentifier(node)) return names.has(node.text) && nearestDeclarations(node, node.text).every((declaration) => isImportBinding(declaration));
    const member = ts.isPropertyAccessExpression(node) ? node.name.text : ts.isElementAccessExpression(node) ? stringValue(unwrapExpression(node.argumentExpression)) : null;
    if (member === "process") return isGlobalObject(node.expression);
    if (member !== "default") return false;
    const holder = unwrapExpression(node.expression);
    return ts.isIdentifier(holder) && namespaces.has(holder.text);
  };
  return { names, named, isProcess };
}

/** A destructured key as the gate reads it: a plain, quoted or numeric name, or a computed one whose expression is such a literal; undefined for any other computed key; null for an element with no key (a nested array pattern). */
function destructuredKey(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (!ts.isComputedPropertyName(name)) return null;
  const expression = unwrapExpression(name.expression);
  return ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression) || ts.isNumericLiteral(expression) ? expression.text : undefined;
}

/**
 * The names of a module's exported functions: a function declaration, a
 * class, or a variable holding an arrow, a function or class expression, or
 * the name of one of those, exported where it is declared or by name in
 * `export { }`. Whoever imports the module's default holds it, whatever it
 * is.
 */
function exportedFunctions(module) {
  const local = new Set();
  const exported = new Set();
  const exports = (node) => (node.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  const isFunctionValue = (expression) => {
    const node = unwrapExpression(expression);
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node) || (ts.isIdentifier(node) && local.has(node.text));
  };
  for (const statement of module.tree.statements) {
    if (!ts.isFunctionDeclaration(statement) && !ts.isClassDeclaration(statement)) continue;
    if (statement.name === undefined) continue;
    local.add(statement.name.text);
    if (exports(statement)) exported.add(statement.name.text);
  }
  for (const statement of module.tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined || !isFunctionValue(declaration.initializer)) continue;
      local.add(declaration.name.text);
      if (exports(statement)) exported.add(declaration.name.text);
    }
  }
  for (const statement of module.tree.statements) {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier !== undefined || statement.isTypeOnly || statement.exportClause === undefined || !ts.isNamedExports(statement.exportClause)) continue;
    for (const element of statement.exportClause.elements) if (!element.isTypeOnly && local.has((element.propertyName ?? element.name).text)) exported.add(element.name.text);
  }
  return exported;
}

/** A module's value edges, and what the walk cannot follow. */
function moduleEdges(module) {
  const edges = [];
  const blind = [];
  for (const statement of module.tree.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      if (statement.importClause?.isTypeOnly) continue;
      const specifier = statement.moduleSpecifier.text;
      const detail = blindSpecifier(specifier);
      if (detail !== null) blind.push({ node: statement, detail });
      else edges.push({ specifier, node: statement });
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      if (statement.isTypeOnly || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const detail = blindSpecifier(specifier);
      if (detail !== null) blind.push({ node: statement, detail });
      else edges.push({ specifier, node: statement });
    } else if (ts.isImportEqualsDeclaration(statement) && ts.isExternalModuleReference(statement.moduleReference)) {
      blind.push({ node: statement, detail: "an `import = require()`" });
    }
  }
  // Loaders by the names they are imported as, and the modules they come from held whole.
  const loaders = new Map();
  const loaderModules = new Map();
  for (const statement of module.tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    const from = statement.moduleSpecifier.text;
    const offers = WORKER_MODULES.has(from) ? ["Worker"] : MODULE_MODULES.has(from) ? ["createRequire", "registerHooks", "register"] : PROCESS_MODULES.has(from) ? ["getBuiltinModule", ...PROCESS_LOADERS.keys()] : null;
    if (clause === undefined || clause.isTypeOnly || offers === null) continue;
    const bindings = clause.namedBindings;
    const whole = clause.name?.text ?? (bindings !== undefined && ts.isNamespaceImport(bindings) ? bindings.name.text : null);
    if (whole !== null && !PROCESS_MODULES.has(from)) loaderModules.set(whole, from);
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (element.isTypeOnly) continue;
      if (offers.includes(imported)) loaders.set(element.name.text, imported);
      else if (MODULE_MODULES.has(from) && !MODULE_SAFE.has(imported)) loaders.set(element.name.text, `module:${imported}`);
    }
  }
  // One finding a use; a use reached by two loaders names both.
  const reported = new Map();
  const blindUse = (node, detail) => {
    const use = useOf(node);
    const item = reported.get(use);
    if (item === undefined) {
      const fresh = { node: use, detail };
      reported.set(use, fresh);
      blind.push(fresh);
    } else if (!item.detail.includes(detail)) {
      item.detail = `${item.detail}, and ${detail}`;
    }
  };
  // A member read off a name holding `node:module` whole, by a plain or literal name.
  const offModule = (node, member) => {
    const object = unwrapExpression(node.expression);
    return ts.isIdentifier(object) && MODULE_MODULES.has(loaderModules.get(object.text) ?? "") && member !== null && !MODULE_SAFE.has(member);
  };
  // A member read off `process`, as signalReads reads it.
  const { isProcess } = processReading(module);
  const offProcess = (node) => isProcess(node.expression);
  // A key taken off `process` itself by destructuring: of the object pattern a declaration, a parameter or a binding
  // gives `process` (or has it as its default), or of an object literal `process` is assigned to.
  const takenOffProcess = (element) => {
    const pattern = element.parent;
    const holder = pattern.parent;
    return ts.isObjectBindingPattern(pattern) && (ts.isVariableDeclaration(holder) || ts.isParameter(holder) || ts.isBindingElement(holder)) && holder.initializer !== undefined && isProcess(holder.initializer);
  };
  const assignedOffProcess = (property) => {
    const literal = property.parent;
    const up = literal.parent;
    return ts.isObjectLiteralExpression(literal) && ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.left === literal && isProcess(up.right);
  };
  // The global object used other than to read a member by a plain or literal name, or under typeof.
  const globalUse = (node) => {
    if (!isGlobalObject(node)) return false;
    let at = node;
    while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isTypeAssertionExpression(at.parent)) at = at.parent;
    const up = at.parent;
    if (ts.isPropertyAccessExpression(up) && up.expression === at) return false;
    if (ts.isElementAccessExpression(up) && up.expression === at && stringValue(unwrapExpression(up.argumentExpression)) !== null) return false;
    return !ts.isTypeOfExpression(up);
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && readsValue(node) && globalUse(node)) blindUse(node, globalDetail(node.text));
    if (ts.isIdentifier(node) && readsValue(node)) {
      const loader = loaders.get(node.text) ?? (BLIND_LOADERS.has(node.text) ? node.text : null);
      if (loader !== null) blindUse(node, loader === "register" ? MODULE_REGISTER : loader.startsWith("module:") ? moduleMemberDetail(loader.slice("module:".length)) : BLIND_LOADERS.get(loader) ?? PROCESS_LOADERS.get(loader));
      else if (loaderModules.has(node.text) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node) && !(ts.isElementAccessExpression(node.parent) && node.parent.expression === node && stringValue(unwrapExpression(node.parent.argumentExpression)) !== null)) {
        blindUse(node, `\`${loaderModules.get(node.text)}\` held whole, which the walk does not follow`);
      }
    } else if (ts.isPropertyAccessExpression(node) && BLIND_LOADERS.has(node.name.text)) {
      blindUse(node, BLIND_LOADERS.get(node.name.text));
    } else if (ts.isElementAccessExpression(node) && BLIND_LOADERS.has(stringValue(node.argumentExpression))) {
      blindUse(node, BLIND_LOADERS.get(stringValue(node.argumentExpression)));
    } else if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && offModule(node, ts.isPropertyAccessExpression(node) ? node.name.text : stringValue(unwrapExpression(node.argumentExpression)))) {
      const member = ts.isPropertyAccessExpression(node) ? node.name.text : stringValue(unwrapExpression(node.argumentExpression));
      blindUse(node, member === "register" ? MODULE_REGISTER : moduleMemberDetail(member));
    } else if ((ts.isPropertyAccessExpression(node) && node.name.text === "constructor") || (ts.isElementAccessExpression(node) && stringValue(unwrapExpression(node.argumentExpression)) === "constructor")) {
      blindUse(node, CONSTRUCTOR_MEMBER);
    } else if (ts.isPropertyAccessExpression(node) && PROCESS_LOADERS.has(node.name.text) && offProcess(node)) {
      blindUse(node, PROCESS_LOADERS.get(node.name.text));
    } else if (ts.isElementAccessExpression(node) && PROCESS_LOADERS.has(stringValue(unwrapExpression(node.argumentExpression))) && offProcess(node)) {
      blindUse(node, PROCESS_LOADERS.get(stringValue(unwrapExpression(node.argumentExpression))));
    } else if (ts.isBindingElement(node) && ts.isIdentifier(node.propertyName ?? node.name) && BLIND_LOADERS.has((node.propertyName ?? node.name).text)) {
      let holder = node.parent;
      while (holder !== undefined && !ts.isVariableDeclaration(holder) && !ts.isParameter(holder)) holder = holder.parent;
      blindUse(holder ?? node, BLIND_LOADERS.get((node.propertyName ?? node.name).text));
    } else if (ts.isBindingElement(node) && takenOffProcess(node) && PROCESS_LOADERS.has(destructuredKey(node.propertyName ?? node.name))) {
      blindUse(node, PROCESS_LOADERS.get(destructuredKey(node.propertyName ?? node.name)));
    } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && assignedOffProcess(node) && PROCESS_LOADERS.has(destructuredKey(node.name))) {
      blindUse(node, PROCESS_LOADERS.get(destructuredKey(node.name)));
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const literal = stringValue(node.arguments[0]);
        if (literal === null) blind.push({ node, detail: "an `import()` of something not a string literal" });
        else if (blindSpecifier(literal) !== null) blind.push({ node, detail: blindSpecifier(literal) });
        else if (MODULE_MODULES.has(literal)) blind.push({ node, detail: "an `import()` of `node:module`, whose loaders the walk does not follow" });
        else edges.push({ specifier: literal, node });
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        blind.push({ node, detail: "a `require()`" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return { edges, blind };
}

/** A read as the expression it is used in: through members, calls, `new`, parentheses, `!` and `as`. */
function useOf(node) {
  let at = node;
  for (;;) {
    const up = at.parent;
    if (
      ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === at) ||
      ((ts.isCallExpression(up) || ts.isNewExpression(up)) && up.expression === at) ||
      ts.isParenthesizedExpression(up) ||
      ts.isNonNullExpression(up) ||
      (ts.isAsExpression(up) && up.expression === at)
    ) {
      at = up;
    } else {
      return at;
    }
  }
}

/** Breadth-first reach from `starts`, with each module's parent for its chain. */
function walkReach(repositoryRoot, read, starts, within = () => true) {
  const parent = new Map();
  const problems = [];
  const queue = [];
  for (const start of starts) {
    if (!parent.has(start)) {
      parent.set(start, null);
      queue.push(start);
    }
  }
  while (queue.length > 0) {
    const file = queue.shift();
    const { edges, blind } = moduleEdges(read(file));
    const local = blind.map((item) => ({ file, ...item }));
    for (const edge of edges) {
      if (edge.specifier.startsWith("#")) {
        local.push({ file, node: edge.node, detail: `\`${edge.specifier}\`, a subpath import the walk does not resolve` });
        continue;
      }
      const target = resolveSpecifier(repositoryRoot, file, edge.specifier);
      if (target === undefined) {
        local.push({ file, node: edge.node, detail: `\`${edge.specifier}\`, which resolves to no file` });
        continue;
      }
      if (target === null || parent.has(target) || !within(target)) continue;
      parent.set(target, file);
      queue.push(target);
    }
    problems.push(...local.sort((a, b) => a.node.getStart() - b.node.getStart()));
  }
  return { parent, problems };
}

function chainOf(parent, file, name) {
  const chain = [];
  for (let at = file; at !== null && at !== undefined; at = parent.get(at)) chain.push(name(at));
  return chain.join(" <- ");
}

/* -------------------------------------------------------------------------- */
/* Bindings and calls                                                          */
/* -------------------------------------------------------------------------- */

/**
 * What a module imports that this gate follows: fs APIs by name or through a
 * namespace, child_process spawns, `runCapture`, and `kill` from process.
 */
function moduleBindings(repositoryRoot, module) {
  const named = new Map();
  const fsNamespaces = new Set();
  const promisesNamespaces = new Set();
  const spawnNamespaces = new Set();
  const captureNamespaces = new Set();
  for (const statement of module.tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly) continue;
    const from = statement.moduleSpecifier.text;
    const isFs = FS_MODULES.has(from);
    const isPromises = FS_PROMISES_MODULES.has(from);
    const isChild = CHILD_PROCESS_MODULES.has(from);
    const isProcess = PROCESS_MODULES.has(from);
    const target = from.startsWith(".") ? resolveRelative(module.absolute, from) : null;
    const isCapture = target !== null && posixPath(relative(resolve(repositoryRoot, SOURCE_ROOT), target)) === CAPTURE_MODULE;
    const bindings = clause.namedBindings;
    const whole = clause.name?.text ?? (bindings !== undefined && ts.isNamespaceImport(bindings) ? bindings.name.text : null);
    if (whole !== null) {
      if (isFs) fsNamespaces.add(whole);
      if (isPromises) promisesNamespaces.add(whole);
      if (isChild) spawnNamespaces.add(whole);
      if (isCapture) captureNamespaces.add(whole);
    }
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      const local = element.name.text;
      if (imported === "default") {
        if (isFs) fsNamespaces.add(local);
        if (isPromises) promisesNamespaces.add(local);
        if (isChild) spawnNamespaces.add(local);
        continue;
      }
      if (isFs && imported === "promises") promisesNamespaces.add(local);
      else if ((isFs || isPromises) && (REMOVALS.has(imported) || isMaker(imported))) named.set(local, { kind: "fs", api: imported });
      else if (isChild && SPAWNS.has(imported)) named.set(local, { kind: "spawn", api: imported });
      else if (isProcess && imported === "kill") named.set(local, { kind: "kill", api: "kill" });
      else if (isCapture && imported === CAPTURE_FUNCTION) named.set(local, { kind: "spawn", api: CAPTURE_FUNCTION });
    }
  }
  return { named, fsNamespaces, promisesNamespaces, spawnNamespaces, captureNamespaces };
}

function isMaker(api) {
  return WRITE_MAKERS.has(api) || OPEN_MAKERS.has(api) || TEMP_MAKERS.has(api) || DESTINATION_MAKERS.has(api);
}

/** What a callee expression names: `{ kind, api }`, or null. */
function calleeOf(bindings, expression) {
  if (ts.isIdentifier(expression)) return bindings.named.get(expression.text) ?? null;
  if (!ts.isPropertyAccessExpression(expression)) return null;
  const api = expression.name.text;
  // `ns.default` off a namespace is the module's default, which for a builtin is the module: read it as `ns`.
  const namespaceOf = (node) =>
    ts.isPropertyAccessExpression(node) && node.name.text === "default" && ts.isIdentifier(node.expression) ? node.expression : node;
  const object = namespaceOf(expression.expression);
  if (ts.isIdentifier(object)) {
    if (bindings.fsNamespaces.has(object.text) || bindings.promisesNamespaces.has(object.text)) {
      return REMOVALS.has(api) || isMaker(api) ? { kind: "fs", api } : null;
    }
    if (bindings.spawnNamespaces.has(object.text)) return SPAWNS.has(api) ? { kind: "spawn", api } : null;
    if (bindings.captureNamespaces.has(object.text)) return api === CAPTURE_FUNCTION ? { kind: "spawn", api } : null;
  }
  if (
    ts.isPropertyAccessExpression(object) &&
    object.name.text === "promises" &&
    ts.isIdentifier(namespaceOf(object.expression)) &&
    bindings.fsNamespaces.has(namespaceOf(object.expression).text)
  ) {
    return REMOVALS.has(api) || isMaker(api) ? { kind: "fs", api } : null;
  }
  return null;
}

function isInTypePosition(node) {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if (ts.isTypeNode(at) && !ts.isExpressionWithTypeArguments(at)) return true;
    if (ts.isStatement(at) || ts.isSourceFile(at)) return false;
  }
  return false;
}

/** The nearest enclosing function with a name, or `<module>`. */
function enclosingFunction(node) {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isGetAccessor(at) || ts.isSetAccessor(at)) && at.name !== undefined) {
      return { name: at.name.getText(), node: at };
    }
    if (ts.isConstructorDeclaration(at)) return { name: "constructor", node: at };
    if (ts.isArrowFunction(at) || ts.isFunctionExpression(at)) {
      const holder = at.parent;
      if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return { name: holder.name.text, node: at };
      if (ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder)) return { name: holder.name.getText(), node: at };
      if (ts.isFunctionExpression(at) && at.name !== undefined) return { name: at.name.text, node: at };
    }
  }
  return { name: "<module>", node: null };
}

/**
 * Every use of a followed binding that is not a call: a removal or spawn API
 * held, passed, defaulted or re-exported, whose later call cannot be seen.
 */
function escapedReferences(bindings, module) {
  const escapes = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && !isInTypePosition(node)) {
      const parent = node.parent;
      const declaring = ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
      const isCallee = isClimbedCallee(node);
      const named = bindings.named.get(node.text);
      if (!declaring && !isCallee && named !== undefined && (named.kind === "spawn" || REMOVALS.has(named.api))) {
        if (!(ts.isPropertyAccessExpression(parent) && parent.name === node)) escapes.push(node);
      }
      const isNamespace =
        bindings.fsNamespaces.has(node.text) ||
        bindings.promisesNamespaces.has(node.text) ||
        bindings.spawnNamespaces.has(node.text) ||
        bindings.captureNamespaces.has(node.text);
      if (!declaring && isNamespace && !(ts.isPropertyAccessExpression(parent) && parent.expression === node)) {
        if (!(ts.isPropertyAccessExpression(parent) && parent.name === node)) escapes.push(node);
      }
    }
    if (ts.isPropertyAccessExpression(node) && !isInTypePosition(node)) {
      const callee = calleeOf(bindings, node);
      const isCallee = isClimbedCallee(node);
      if (callee !== null && !isCallee && (callee.kind === "spawn" || REMOVALS.has(callee.api))) escapes.push(node);
      // `fs.promises` held as a value hides every call made through it.
      if (
        node.name.text === "promises" &&
        ts.isIdentifier(node.expression) &&
        bindings.fsNamespaces.has(node.expression.text) &&
        !ts.isPropertyAccessExpression(node.parent)
      ) {
        escapes.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return escapes;
}

/** A use read through parentheses and the right side of `??`: the value as written there, and what holds it. */
function climb(use) {
  let value = use;
  let holder = use.parent;
  while (
    ts.isParenthesizedExpression(holder) ||
    (ts.isBinaryExpression(holder) && holder.right === value && holder.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    value = holder;
    holder = holder.parent;
  }
  return { value, holder };
}

/** Whether a use is what a call calls, through parentheses and the right side of `??`. */
function isClimbedCallee(use) {
  const { value, holder } = climb(use);
  return ts.isCallExpression(holder) && holder.expression === value;
}

/** A callee read through parentheses and the right side of `??`. */
function unwrapCallee(expression) {
  let callee = expression;
  while (
    ts.isParenthesizedExpression(callee) ||
    (ts.isBinaryExpression(callee) && callee.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
  ) {
    callee = ts.isParenthesizedExpression(callee) ? callee.expression : callee.right;
  }
  return callee;
}

/** The names a declaration's name binds, through destructuring. */
function bindingNames(name) {
  if (ts.isIdentifier(name)) return [name.text];
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    return name.elements.flatMap((element) => (ts.isOmittedExpression(element) ? [] : bindingNames(element.name)));
  }
  return [];
}

function isImportBinding(node) {
  return ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node);
}

const BLOCK_SCOPED = ts.NodeFlags.Let | ts.NodeFlags.Const;

/** The declarations of `name` that one scope makes: a function's parameters
 *  and `var`s, a block's or the module's `let`, `const`, functions, classes
 *  and imports, a `for` head's, a catch clause's. */
function scopeDeclarations(scope, name) {
  const found = [];
  const binds = (binding) => bindingNames(binding).includes(name);
  const vars = (root) => {
    const visit = (node) => {
      if (node !== root && ts.isFunctionLike(node)) return;
      if (ts.isVariableDeclarationList(node) && (node.flags & BLOCK_SCOPED) === 0) {
        for (const declaration of node.declarations) if (binds(declaration.name)) found.push(declaration);
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
  };
  if (ts.isFunctionLike(scope)) {
    for (const parameter of scope.parameters) if (binds(parameter.name)) found.push(parameter);
    if (ts.isFunctionExpression(scope) && scope.name?.text === name) found.push(scope);
    if (scope.body !== undefined) vars(scope.body);
  }
  let statements = null;
  if (ts.isSourceFile(scope) || ts.isBlock(scope) || ts.isModuleBlock(scope)) statements = scope.statements;
  if (ts.isCaseBlock(scope)) statements = scope.clauses.flatMap((clause) => [...clause.statements]);
  if (statements !== null) {
    for (const statement of statements) {
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement)) && statement.name?.text === name) found.push(statement);
      if (ts.isVariableStatement(statement) && (statement.declarationList.flags & BLOCK_SCOPED) !== 0) {
        for (const declaration of statement.declarationList.declarations) if (binds(declaration.name)) found.push(declaration);
      }
      if (ts.isImportEqualsDeclaration(statement) && statement.name.text === name) found.push(statement);
      const clause = ts.isImportDeclaration(statement) ? statement.importClause : undefined;
      if (clause !== undefined && !clause.isTypeOnly) {
        if (clause.name?.text === name) found.push(clause);
        const bindings = clause.namedBindings;
        if (bindings !== undefined && ts.isNamespaceImport(bindings) && bindings.name.text === name) found.push(bindings);
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) if (!element.isTypeOnly && element.name.text === name) found.push(element);
        }
      }
    }
    if (ts.isSourceFile(scope)) vars(scope);
  }
  const head = ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope) ? scope.initializer : undefined;
  if (head !== undefined && ts.isVariableDeclarationList(head) && (head.flags & BLOCK_SCOPED) !== 0) {
    for (const declaration of head.declarations) if (binds(declaration.name)) found.push(declaration);
  }
  if (ts.isCatchClause(scope) && scope.variableDeclaration !== undefined && binds(scope.variableDeclaration.name)) found.push(scope.variableDeclaration);
  return found;
}

/** The declarations of `name` in the nearest scope around `node` that declares it, overload signatures left out; [] when none does. */
function nearestDeclarations(node, name) {
  for (let at = node.parent; at !== undefined; at = at.parent) {
    const found = scopeDeclarations(at, name).filter((declaration) => !(ts.isFunctionDeclaration(declaration) && declaration.body === undefined));
    if (found.length > 0) return found;
  }
  return [];
}

/** The function a declaration names, when the gate may follow into it: a
 *  function declaration with a body, or a `const` holding an arrow or a
 *  function expression. Null for anything else (`let`, `var`, a parameter, a
 *  call's result). */
function followableFunction(declaration) {
  if (ts.isFunctionDeclaration(declaration) && declaration.body !== undefined) return declaration;
  if (
    ts.isVariableDeclaration(declaration) &&
    ts.isIdentifier(declaration.name) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined
  ) {
    let initializer = declaration.initializer;
    while (ts.isParenthesizedExpression(initializer)) initializer = initializer.expression;
    if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) return initializer;
  }
  return null;
}

/** Every name the module assigns to anywhere: the target of `=` and the
 *  compound assignments, destructuring assignment included, `++`, `--`, and
 *  a `for ... in` or `for ... of` head that is not a declaration. */
function assignedNames(module) {
  const names = new Set();
  const targets = (node) => {
    if (ts.isIdentifier(node)) names.add(node.text);
    else if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) targets(node.expression);
    else if (ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties) {
        if (ts.isShorthandPropertyAssignment(property)) names.add(property.name.text);
        else if (ts.isPropertyAssignment(property)) targets(property.initializer);
        else if (ts.isSpreadAssignment(property)) targets(property.expression);
      }
    } else if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) targets(ts.isSpreadElement(element) ? element.expression : element);
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) targets(node.left);
  };
  const visit = (node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      targets(node.left);
    }
    if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      targets(node.operand);
    }
    if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) targets(node.initializer);
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return names;
}

/** Whether a function reads `arguments`, itself or in an arrow inside it
 *  (an arrow has none of its own); a nested function's own does not count. */
function readsArguments(fn) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isIdentifier(node) && node.text === "arguments" && readsValue(node)) {
      found = true;
      return;
    }
    if (node !== fn && ts.isFunctionLike(node) && !ts.isArrowFunction(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return found;
}

/** Whether a variable is declared by an `export` statement. */
function isExportedVariable(declaration) {
  const statement = declaration.parent?.parent;
  return statement !== undefined && ts.isVariableStatement(statement) && (statement.modifiers ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
}

/** Whether an identifier reads a value: not a name being declared, a property's name, a type, or the operand of `typeof`. */
function readsValue(node) {
  const parent = node.parent;
  if (isInTypePosition(node) || ts.isTypeOfExpression(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isBindingElement(parent)) && (parent.name === node || parent.propertyName === node)) return false;
  if ((ts.isParameter(parent) || ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent)) && parent.name === node) return false;
  if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isLabeledStatement(parent)) return false;
  if (ts.isModuleDeclaration(parent) && parent.name === node) return false;
  return true;
}

/**
 * Every escaped removal or spawn binding, followed through the module, and
 * the shape of each escape's use, which goes in its key: "as the default of
 * `x`", "as the value of `x`", "passed to `f` as `p`", or ": <why>" for a use
 * the gate cannot follow. So an entry vouches for that use, and moving
 * the binding to another use stales it.
 *
 * Where a binding is a parameter's default or a variable's value (`x ??
 * binding` and parentheses too), that name holds it in that function (the
 * module, for a module-level variable; an exported one is also a finding).
 * Passed as an argument, the callee is resolved by scope: the nearest
 * declaration of its name must be the module's or a local function
 * declaration, or a `const` holding an arrow or a function expression, whose
 * name is assigned nowhere in the module, that does not read `arguments`, with
 * no spread argument before the binding; then the parameter it lands in (a
 * `this` parameter is not one) holds it in that function. Each name that holds
 * it is followed the same way, a name in a scope once. Calls through a name
 * that holds a binding are checked as direct calls are (see aliasCallee); any
 * other use of such a name is `unfollowed`, a finding of its own whose key
 * carries its why. A namespace or `fs.promises` held as a value is not
 * followed: its key says where it went. What this does not see is named in the
 * header.
 */
function followEscapes(bindings, module, escapes) {
  const aliases = new Map();
  const unfollowed = [];
  const shapes = new Map();
  const assigned = assignedNames(module);
  // Gives `name` in `scope` the binding; returns why it cannot, or null.
  const give = (scope, name, target) => {
    const known = aliases.get(scope)?.get(name);
    if (known !== undefined) return known.api === target.api ? null : `it reaches \`${name}\`, which already holds \`${known.api}\``;
    if (!aliases.has(scope)) aliases.set(scope, new Map());
    aliases.get(scope).set(name, target);
    const visit = (node) => {
      if (ts.isIdentifier(node) && node.text === name && readsValue(node)) follow(node, target, name);
      ts.forEachChild(node, visit);
    };
    visit(scope);
    return null;
  };
  // The shape of a use, for an escape's key. `held` is the name the use reads,
  // or null for a binding read straight from its import; `target` is null for
  // one the gate does not follow. A use of a held name the gate cannot follow
  // is pushed as unfollowed.
  const follow = (use, target, held) => {
    const { value, holder } = climb(use);
    const cannot = (why) => {
      if (held !== null) unfollowed.push({ node: use, name: held, why });
      return `: ${why}`;
    };
    const hold = (scope, name, shape, notFollowed) => {
      if (target === null) return cannot(notFollowed);
      const why = give(scope, name, target);
      return why === null ? ` ${shape}` : cannot(why);
    };
    if (ts.isCallExpression(holder) && holder.expression === value) return " called";
    if (ts.isParameter(holder) && holder.initializer === value && ts.isIdentifier(holder.name)) {
      const name = holder.name.text;
      return hold(holder.parent, name, `as the default of \`${name}\``, `it is the default of \`${name}\`, which the gate does not follow`);
    }
    if (ts.isVariableDeclaration(holder) && holder.initializer === value && ts.isIdentifier(holder.name)) {
      const name = holder.name.text;
      let scope = holder.parent;
      while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
      if (isExportedVariable(holder)) {
        if (target !== null) give(scope, name, target);
        return cannot(`it is exported as \`${name}\``);
      }
      return hold(scope, name, `as the value of \`${name}\``, `it is the value of \`${name}\`, which the gate does not follow`);
    }
    if (ts.isCallExpression(holder) && holder.arguments.includes(value)) {
      const callee = holder.expression;
      if (!ts.isIdentifier(callee)) return cannot("it is passed to a callee the gate cannot resolve");
      const index = holder.arguments.indexOf(value);
      if (holder.arguments.slice(0, index).some((argument) => ts.isSpreadElement(argument))) return cannot("it is passed after a spread argument");
      const declarations = nearestDeclarations(callee, callee.text);
      if (declarations.some(isImportBinding)) return cannot("it is passed to a function from another module");
      if (declarations.length > 0 && assigned.has(callee.text)) return cannot("it is passed to a function whose name is assigned elsewhere");
      const fn = declarations.length === 1 ? followableFunction(declarations[0]) : null;
      if (fn === null) return cannot("it is passed to a callee the gate cannot resolve");
      if (readsArguments(fn)) return cannot("it is passed to a function that reads `arguments`");
      const parameter = fn.parameters.filter((each) => !(ts.isIdentifier(each.name) && each.name.text === "this"))[index];
      if (parameter === undefined || parameter.dotDotDotToken !== undefined || !ts.isIdentifier(parameter.name)) {
        return cannot("it is passed where the function has no plain parameter to take it");
      }
      const name = parameter.name.text;
      return hold(fn, name, `passed to \`${callee.text}\` as \`${name}\``, `it is passed to \`${callee.text}\`, which the gate does not follow`);
    }
    if (ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.EqualsToken) return cannot("it is assigned to a name it was not declared with");
    if (ts.isShorthandPropertyAssignment(holder) || ts.isPropertyAssignment(holder) || ts.isSpreadAssignment(holder)) return cannot("it is put in an object");
    if (ts.isArrayLiteralExpression(holder) || ts.isSpreadElement(holder)) return cannot("it is put in an array");
    if (ts.isReturnStatement(holder) || (ts.isArrowFunction(holder) && holder.body === value)) return cannot("it is returned");
    if (ts.isExportSpecifier(holder) || ts.isExportAssignment(holder)) return cannot("it is exported");
    return cannot("it is used where the gate cannot follow it");
  };
  for (const escape of escapes) {
    const target = ts.isIdentifier(escape) ? (bindings.named.get(escape.text) ?? null) : calleeOf(bindings, escape);
    const followed = target !== null && (target.kind === "spawn" || REMOVALS.has(target.api)) ? target : null;
    shapes.set(escape, follow(escape, followed, null));
  }
  return { aliases, unfollowed, shapes };
}

/**
 * What a call through an escaped binding's name runs, from the nearest scope
 * that gives the name one; or null. The callee is read through parentheses and
 * the right side of `??`, as followEscapes reads a use, so `(name)(...)` and
 * `(x ?? name)(...)` are checked as `name(...)` is.
 */
function aliasCallee(aliases, call) {
  const callee = unwrapCallee(call.expression);
  if (!ts.isIdentifier(callee)) return null;
  for (let at = call.parent; at !== undefined; at = at.parent) {
    if (!ts.isFunctionLike(at) && !ts.isSourceFile(at)) continue;
    const found = aliases.get(at)?.get(callee.text);
    if (found !== undefined) return found;
  }
  return null;
}

/** What a call runs: a direct callee (through parentheses and `??` too), or a name that holds an escaped binding. */
function callTarget(bindings, aliases, call) {
  return calleeOf(bindings, unwrapCallee(call.expression)) ?? aliasCallee(aliases, call);
}

/* -------------------------------------------------------------------------- */
/* Rule B: made here, replace                                                 */
/* -------------------------------------------------------------------------- */

/** The texts a function made, each with where, in source order. */
/** The nearest function of any kind around a node (an arrow or a callback too), or null at module level. */
function nearestFunction(node) {
  for (let at = node.parent; at !== undefined; at = at.parent) if (ts.isFunctionLike(at)) return at;
  return null;
}

/** Whether an expression reads a local name that is given another value somewhere: a `let`, `var` or parameter assigned after it is declared. */
function readsRebound(expression) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isIdentifier(node) && readsValue(node)) {
      for (const declaration of nearestDeclarations(node, node.text)) {
        const rebindable =
          (ts.isParameter(declaration) && ts.isIdentifier(declaration.name)) ||
          (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) === 0);
        if (rebindable && assignmentsTo(declaration).length > 0) found = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
}

/** A literal the gate reads as itself: a string, a template with no substitution, a number, `true` or `false`. */
function isLiteralValue(node) {
  const value = unwrapExpression(node);
  if (ts.isPrefixUnaryExpression(value) && value.operator === ts.SyntaxKind.MinusToken) return ts.isNumericLiteral(value.operand);
  return stringValue(value) !== null || ts.isNumericLiteral(value) || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword;
}

/**
 * An options object literal whose every property is a plain name or string key
 * with a literal value, as a map from key to value (the last of a repeated key);
 * null for anything else: a shorthand, a computed key, a spread, a method, a
 * value that is not a literal, or no object literal at all.
 */
function literalOptions(options) {
  const node = options === undefined ? undefined : unwrapExpression(options);
  if (node === undefined || !ts.isObjectLiteralExpression(node)) return null;
  const values = new Map();
  for (const property of node.properties) {
    if (!ts.isPropertyAssignment(property)) return null;
    if (!ts.isIdentifier(property.name) && !ts.isStringLiteral(property.name)) return null;
    if (!isLiteralValue(property.initializer)) return null;
    values.set(property.name.text, unwrapExpression(property.initializer));
  }
  return values;
}

/** COPYFILE_EXCL as the whole argument: the name, or a member of plain names ending in it (`constants.COPYFILE_EXCL`). */
function isPlainCopyExclusive(argument) {
  if (argument === undefined) return false;
  let node = unwrapExpression(argument);
  if (ts.isIdentifier(node)) return node.text === "COPYFILE_EXCL";
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== "COPYFILE_EXCL") return false;
  for (node = unwrapExpression(node.expression); ts.isPropertyAccessExpression(node); node = unwrapExpression(node.expression));
  return ts.isIdentifier(node);
}

/**
 * Whether a maker call creates its path exclusively, so the path did not exist
 * before it. An options object counts only when literalOptions reads it whole,
 * and the flag that makes it exclusive is a literal; COPYFILE_EXCL counts only
 * as the whole argument.
 */
function createsExclusively(api, call) {
  const [, second, third] = call.arguments;
  if (api === "writeFile" || api === "writeFileSync") {
    const flag = literalOptions(third)?.get("flag");
    return flag !== undefined && stringValue(flag)?.includes("x") === true;
  }
  if (OPEN_MAKERS.has(api)) return stringValue(second === undefined ? undefined : unwrapExpression(second))?.includes("x") === true;
  if (api === "mkdir" || api === "mkdirSync") {
    if (second === undefined) return true;
    const options = unwrapExpression(second);
    if (ts.isNumericLiteral(options) || ts.isStringLiteral(options)) return true;
    const values = literalOptions(second);
    if (values === null) return false;
    const recursive = values.get("recursive");
    return recursive === undefined || recursive.kind === ts.SyntaxKind.FalseKeyword;
  }
  if (api === "copyFile" || api === "copyFileSync") return isPlainCopyExclusive(third);
  // A link's or symlink's destination names a file that may hold another's content: never made.
  return false;
}

/**
 * Every path each function created exclusively, by expression text, with
 * where: a write or open with an `x` flag, `mkdir` without `recursive`,
 * `copyFile` with COPYFILE_EXCL, the destination of a link or symlink, the
 * value `mkdtemp` returned, and the destination of a rename whose source was
 * created so. A path that reads a name given another value somewhere does not
 * count. Keyed by the nearest function of any kind, so a callback's creation
 * is not its caller's.
 */
function madePaths(bindings, module, aliases) {
  const made = new Map();
  const add = (fn, expression, pos) => {
    if (readsRebound(expression)) return;
    if (!made.has(fn)) made.set(fn, []);
    made.get(fn).push({ text: collapse(expression.getText()), pos });
  };
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = callTarget(bindings, aliases, node);
      if (callee?.kind === "fs") {
        const fn = nearestFunction(node);
        const [first, second] = node.arguments;
        if ((WRITE_MAKERS.has(callee.api) || OPEN_MAKERS.has(callee.api)) && first !== undefined && createsExclusively(callee.api, node)) add(fn, first, node.end);
        if (DESTINATION_MAKERS.has(callee.api) && second !== undefined) {
          const renamed = RENAMES.has(callee.api) && first !== undefined && madeBefore(made, fn, first.getText(), node.pos);
          if (renamed || createsExclusively(callee.api, node)) add(fn, second, node.end);
        }
        if (TEMP_MAKERS.has(callee.api)) {
          let holder = node.parent;
          if (ts.isAwaitExpression(holder)) holder = holder.parent;
          const reassigned = ts.isVariableDeclaration(holder) && ts.isVariableDeclarationList(holder.parent) && (holder.parent.flags & ts.NodeFlags.Const) === 0 && assignmentsTo(holder).length > 0;
          if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) && !reassigned) add(fn, holder.name, node.end);
          if (ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.EqualsToken) add(fn, holder.left, node.end);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return made;
}

function madeBefore(made, fn, text, pos) {
  return (made.get(fn) ?? []).some((entry) => entry.text === collapse(text) && entry.pos <= pos);
}

/* -------------------------------------------------------------------------- */
/* Rule C: commands                                                           */
/* -------------------------------------------------------------------------- */

/** An expression read through parentheses, `as`, `satisfies`, `!` and `<T>`. */
function unwrapExpression(expression) {
  let node = expression;
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isTypeAssertionExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

/** The value expressions a `let` or `var` is given after its declaration:
 *  each `=` assignment to that very declaration (resolved by scope), or null
 *  for a compound, destructuring, `++`/`--` or `for` head assignment, whose
 *  value the gate does not read. */
function assignmentsTo(declaration) {
  const name = declaration.name.text;
  const values = [];
  const same = (identifier) => ts.isIdentifier(identifier) && identifier.text === name && nearestDeclarations(identifier, name).includes(declaration);
  const inside = (target) => {
    let found = false;
    const visit = (node) => {
      if (found) return;
      if (ts.isIdentifier(node) && same(node)) found = true;
      ts.forEachChild(node, visit);
    };
    visit(target);
    return found;
  };
  const visit = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrapExpression(node.left);
      if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken && same(left)) values.push(node.right);
      else if (inside(node.left)) values.push(null);
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && inside(node.operand)) {
      if (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) values.push(null);
    }
    if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer) && inside(node.initializer)) values.push(null);
    ts.forEachChild(node, visit);
  };
  visit(declaration.getSourceFile());
  return values;
}

/**
 * Every value a command expression may take, each a literal string
 * (`{ value }`) or an expression the gate cannot read (`{ text }`): both sides
 * of `??`, `||` and `&&`, both arms of a conditional, and a name resolved by
 * scope to its declaration: a `const`'s value, a `let` or `var`'s value and
 * every assignment to it, or a parameter's default and whatever a caller
 * passes. An import, a `for` head, a property read or a call is a value the
 * gate cannot read.
 */
function commandLeaves(expression, seen = new Set()) {
  const node = unwrapExpression(expression);
  const literal = stringValue(node);
  if (literal !== null) return [{ value: literal }];
  if (
    ts.isBinaryExpression(node) &&
    [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(node.operatorToken.kind)
  ) {
    return [...commandLeaves(node.left, seen), ...commandLeaves(node.right, seen)];
  }
  if (ts.isConditionalExpression(node)) return [...commandLeaves(node.whenTrue, seen), ...commandLeaves(node.whenFalse, seen)];
  const unread = [{ text: collapse(node.getText()) }];
  if (!ts.isIdentifier(node)) return unread;
  const declarations = nearestDeclarations(node, node.text);
  if (declarations.length !== 1) return unread;
  const [declaration] = declarations;
  if (seen.has(declaration)) return [];
  seen.add(declaration);
  if (ts.isParameter(declaration)) {
    return declaration.initializer === undefined ? unread : [...commandLeaves(declaration.initializer, seen), ...unread];
  }
  if (!ts.isVariableDeclaration(declaration) || !ts.isIdentifier(declaration.name) || !ts.isVariableDeclarationList(declaration.parent)) return unread;
  const head = declaration.parent.parent;
  if (ts.isForInStatement(head) || ts.isForOfStatement(head)) return unread;
  const leaves = declaration.initializer === undefined ? [] : commandLeaves(declaration.initializer, seen);
  if ((declaration.parent.flags & ts.NodeFlags.Const) === 0) {
    for (const value of assignmentsTo(declaration)) leaves.push(...(value === null ? unread : commandLeaves(value, seen)));
  }
  return leaves.length === 0 ? unread : leaves;
}

/** A command's values, each kind sorted once: the literals, and the expressions the gate cannot read. */
function commandSet(expression) {
  const leaves = expression === undefined ? [{ text: "" }] : commandLeaves(expression);
  const values = [...new Set(leaves.filter((leaf) => leaf.value !== undefined).map((leaf) => leaf.value))].sort();
  const unread = [...new Set(leaves.filter((leaf) => leaf.text !== undefined).map((leaf) => leaf.text))].sort();
  return { values, unread };
}

/** The reasons a command fails: it cannot be resolved, or one of its values
 *  is on FORBIDDEN_COMMANDS; and, beside any of those, every value it may
 *  take, so the key changes when one does. */
function commandReasons({ values, unread }, api, call) {
  const reasons = [];
  if (unread.length > 0) reasons.push("its command cannot be resolved");
  for (const value of values) {
    const tool = toolName(value);
    if (value.includes("/") && !value.startsWith("/")) reasons.push(`it runs \`${value}\`, a relative path, which resolves against its working directory`);
    const why = FORBIDDEN_COMMANDS.get(tool);
    if (why !== undefined) reasons.push(`it runs \`${value}\`, ${why}`);
    else if (LAUNCHERS.has(tool)) reasons.push(`it runs \`${value}\`, a launcher, which runs what it is given`);
    else if (PROGRAM_SPAWNS.has(api) && !READ_ONLY_TOOLS.has(tool)) reasons.push(`it runs \`${value}\`, which is not a listed read-only tool`);
    if (tool === "launchctl") {
      const first = firstArgument(call);
      if (first === null) reasons.push("its first argument cannot be read, so `launchctl` may launch what it is given");
      else if (LAUNCHCTL_LAUNCHING.has(first)) reasons.push(`its first argument is \`${first}\`, with which \`launchctl\` launches what it is given`);
    }
  }
  if (reasons.length > 0 && values.length + unread.length > 1) {
    const items = [...values.map((value) => `\`${value}\``), ...unread.map((text) => `what \`${text}\` holds`)];
    reasons.push(`its command may be ${items.length === 2 ? items.join(" or ") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`}`);
  }
  return reasons;
}

/** A spawn's first program argument as a literal, or null when the gate cannot
 *  read it: the first element of an array literal, or of a `const` holding
 *  one, that is a string literal or a `const` holding one. */
function firstArgument(call) {
  const second = call.arguments[1];
  if (second === undefined) return null;
  let node = unwrapExpression(second);
  if (ts.isIdentifier(node)) node = constValue(node);
  if (node === null || !ts.isArrayLiteralExpression(node) || node.elements.length === 0) return null;
  const first = unwrapExpression(node.elements[0]);
  if (stringValue(first) !== null) return stringValue(first);
  if (ts.isIdentifier(first)) {
    const value = constValue(first);
    return value === null ? null : stringValue(value);
  }
  return null;
}

/** The value a name holds when it resolves to one `const` with an initializer, unwrapped; null otherwise. */
function constValue(identifier) {
  const declarations = nearestDeclarations(identifier, identifier.text);
  if (declarations.length !== 1) return null;
  const [declaration] = declarations;
  if (
    !ts.isVariableDeclaration(declaration) ||
    !ts.isIdentifier(declaration.name) ||
    !ts.isVariableDeclarationList(declaration.parent) ||
    (declaration.parent.flags & ts.NodeFlags.Const) === 0 ||
    declaration.initializer === undefined
  ) {
    return null;
  }
  return unwrapExpression(declaration.initializer);
}

/** A spawn's key text: its callee, its command's text, and its reasons sorted,
 *  so the entry vouches for that callee, command text and reasons. Its other
 *  arguments and options (comments among them) do not change it, except that
 *  a `shell` option adds a reason, and a reason changes it. */
function spawnKeyText(call, reasons) {
  const command = call.arguments[0] === undefined ? "" : collapse(call.arguments[0].getText());
  return `${collapse(call.expression.getText())}(${command}, ...) [${[...reasons].sort().join("; ")}]`;
}

/** Whether a type annotation is an array type: `T[]`, `readonly T[]`, `Array<T>` or `ReadonlyArray<T>`. */
function isArrayType(type) {
  if (type === undefined) return false;
  if (ts.isArrayTypeNode(type)) return true;
  if (ts.isTypeOperatorNode(type) && type.operator === ts.SyntaxKind.ReadonlyKeyword) return isArrayType(type.type);
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && ["Array", "ReadonlyArray"].includes(type.typeName.text);
}

/** Whether an argument is an array the gate can read as one: an array
 *  literal, or a name declared with an array type or as a `const` holding an
 *  array literal. Node takes a non-array second argument as the options. */
function isArrayArgument(expression) {
  const node = unwrapExpression(expression);
  if (ts.isArrayLiteralExpression(node)) return true;
  if (!ts.isIdentifier(node)) return false;
  const declarations = nearestDeclarations(node, node.text);
  if (declarations.length !== 1) return false;
  const [declaration] = declarations;
  if ((ts.isParameter(declaration) || ts.isVariableDeclaration(declaration)) && isArrayType(declaration.type)) return true;
  return (
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined &&
    ts.isArrayLiteralExpression(unwrapExpression(declaration.initializer))
  );
}

/** What an options object literal says of `shell`: "shell", "unreadable"
 *  (a spread, a computed key that is not a literal, or an accessor or method
 *  under such a key), or null. A `shell` key is read plain, quoted or
 *  computed from a literal; only `shell: false` leaves it off. */
function objectShell(object) {
  let found = null;
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) return "unreadable";
    const name = property.name;
    let key = null;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) key = name.text;
    else if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)) key = name.text;
    else if (ts.isComputedPropertyName(name)) {
      key = stringValue(unwrapExpression(name.expression));
      if (key === null) return "unreadable";
    }
    if (key !== "shell") continue;
    if (ts.isPropertyAssignment(property) && unwrapExpression(property.initializer).kind === ts.SyntaxKind.FalseKeyword) continue;
    found = "shell";
  }
  return found;
}

/**
 * What a spawn's arguments after the command say the gate cannot let pass:
 * `shell` set, options it cannot read, or a second argument it cannot read
 * as an array. For `exec` and `execSync` the second argument is the options;
 * for the rest it is the arguments array, or the options when it is an
 * object, and the third is the options. A function (a callback) is passed by.
 */
function optionReasons(call, api) {
  const reasons = new Set();
  const optionsAt = (argument) => {
    const node = unwrapExpression(argument);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
    if (!ts.isObjectLiteralExpression(node)) {
      reasons.add("its options are not an object literal the gate can read");
      return;
    }
    const shell = objectShell(node);
    if (shell === "shell") reasons.add("its options set `shell`");
    if (shell === "unreadable") reasons.add("its options are not an object literal the gate can read");
  };
  const [, second, third] = call.arguments;
  if (ALWAYS_SHELL.has(api)) {
    if (second !== undefined) optionsAt(second);
    return [...reasons];
  }
  if (second !== undefined) {
    const node = unwrapExpression(second);
    if (ts.isObjectLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) optionsAt(second);
    else if (!isArrayArgument(second)) reasons.add("its arguments are not an array the gate can read");
  }
  if (third !== undefined) optionsAt(third);
  return [...reasons];
}

/** The declarations of the variables a removal's paths read, as text: each
 *  `name = value` (a `let` or `var`'s later assignments too) and each `name
 *  of value` from a `for` head. A removal's key carries them, so re-pointing
 *  a path it names stales its entry. */
function pathDeclarations(paths) {
  const texts = new Set();
  const visit = (node) => {
    if (ts.isIdentifier(node) && readsValue(node)) {
      for (const declaration of nearestDeclarations(node, node.text)) {
        if (!ts.isVariableDeclaration(declaration) || !ts.isVariableDeclarationList(declaration.parent)) continue;
        const head = declaration.parent.parent;
        if (ts.isForOfStatement(head) || ts.isForInStatement(head)) {
          texts.add(`${collapse(declaration.getText())} ${ts.isForOfStatement(head) ? "of" : "in"} ${collapse(head.expression.getText())}`);
          continue;
        }
        texts.add(collapse(declaration.getText()));
        if ((declaration.parent.flags & ts.NodeFlags.Const) === 0 && ts.isIdentifier(declaration.name)) {
          for (const value of assignmentsTo(declaration)) {
            texts.add(value === null ? `${declaration.name.text} is assigned in a way the gate does not read` : `${declaration.name.text} = ${collapse(value.getText())}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const path of paths) if (path !== undefined) visit(path);
  return [...texts].sort();
}

/** One element of a git vector: `{ literal }`, `{ head }` for a flag built
 *  on a literal head (`--since=${n}`, `"--output=" + p`), or `{ value }` for
 *  an operand the gate cannot read. A conditional gives both arms. */
function gitElementChoices(element) {
  const node = unwrapExpression(element);
  const literal = stringValue(node);
  if (literal !== null) return [[{ literal }]];
  if (ts.isConditionalExpression(node)) return [...gitElementChoices(node.whenTrue), ...gitElementChoices(node.whenFalse)];
  if (ts.isTemplateExpression(node)) return [[node.head.text.startsWith("-") ? { head: node.head.text } : { value: collapse(node.getText()) }]];
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    let left = node;
    while (ts.isBinaryExpression(left) && left.operatorToken.kind === ts.SyntaxKind.PlusToken) left = unwrapExpression(left.left);
    const head = stringValue(left);
    return [[head !== null && head.startsWith("-") ? { head } : { value: collapse(node.getText()) }]];
  }
  if (ts.isIdentifier(node)) {
    const value = constValue(node);
    if (value !== null && stringValue(value) !== null) return [[{ literal: stringValue(value) }]];
  }
  return [[{ value: collapse(node.getText()) }]];
}

/** A git vector's forms as the gate reads them: lists of gitElementChoices
 *  tokens, `{ param }` for a parameter of `owner` (the spawner) that its
 *  callers fill, or `{ unread }` with why the gate cannot read a part. Names
 *  are read through a `const`; a conditional gives both arms. */
function gitVectors(expression, owner, spread = false, seen = new Set()) {
  const node = unwrapExpression(expression);
  const unread = (why) => [[{ unread: why }]];
  if (ts.isIdentifier(node)) {
    const declarations = nearestDeclarations(node, node.text);
    if (declarations.length === 1 && ts.isParameter(declarations[0]) && owner !== null && declarations[0].parent === owner) return [[{ param: node.text }]];
    const value = constValue(node);
    if (value !== null && !seen.has(value)) return gitVectors(value, owner, spread, new Set([...seen, value]));
    return unread(`its arguments ${spread ? "spread" : "are"} what \`${node.text}\` holds, which the gate does not follow`);
  }
  if (ts.isConditionalExpression(node)) return [...gitVectors(node.whenTrue, owner, spread, seen), ...gitVectors(node.whenFalse, owner, spread, seen)];
  if (!ts.isArrayLiteralExpression(node)) {
    return unread(spread ? `its arguments spread \`${collapse(node.getText())}\`, which the gate cannot read` : "its arguments are not an array the gate can read");
  }
  let vectors = [[]];
  for (const element of node.elements) {
    const choices = ts.isSpreadElement(element) ? gitVectors(element.expression, owner, true, seen) : gitElementChoices(element);
    vectors = vectors.flatMap((vector) => choices.map((choice) => [...vector, ...choice]));
    if (vectors.length > 32) return unread("its arguments take more forms than the gate reads");
  }
  return vectors;
}

/** The reasons one git vector fails GIT_READ_ONLY, and the spawner's
 *  parameter its callers fill, if any. */
function gitVectorReasons(tokens) {
  const reasons = [];
  let param = null;
  let at = 0;
  for (; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.unread !== undefined) return { reasons: [...reasons, token.unread], param };
    if (token.param !== undefined) {
      param = token.param;
      if (at !== tokens.length - 1) reasons.push("what its callers pass is not the end of its arguments");
      return { reasons, param };
    }
    const flag = token.literal ?? token.head;
    if (flag === undefined || !flag.startsWith("-")) break;
    if (token.literal === "-C" || token.literal === "-c" || GIT_VALUED_GLOBALS.has(token.literal)) {
      const next = tokens[at + 1];
      if (GIT_VALUED_GLOBALS.has(token.literal)) reasons.push(`the global option \`${flag}\` is not on the git allowlist`);
      else if (next === undefined || next.param !== undefined || next.unread !== undefined) reasons.push(`\`${flag}\` is given no value the gate can read`);
      else if (token.literal === "-c" && next.literal === undefined) reasons.push("`-c` is given a value the gate cannot read");
      else if (token.literal === "-c" && !GIT_CONFIGS.has(next.literal)) reasons.push(`\`-c ${next.literal}\` is not a listed config`);
      if (next !== undefined && next.param === undefined && next.unread === undefined) at += 1;
      continue;
    }
    if (!(token.literal !== undefined && GIT_GLOBAL_FLAGS.has(token.literal)) && !GIT_GLOBAL_PREFIXES.some((prefix) => flag.startsWith(prefix))) {
      reasons.push(`the global option \`${flag}\` is not on the git allowlist`);
    }
  }
  const sub = tokens[at];
  if (sub === undefined) return { reasons: [...reasons, "it names no subcommand"], param };
  if (sub.literal === undefined) return { reasons: [...reasons, `its subcommand is \`${sub.value ?? sub.head}\`, which the gate cannot read`], param };
  const spec = GIT_READ_ONLY.get(sub.literal);
  if (spec === undefined) return { reasons: [...reasons, `the subcommand \`${sub.literal}\` is not on the git allowlist`], param };
  let operands = 0;
  let options = true;
  let required = spec.requires === undefined;
  let first = spec.first === undefined;
  for (at += 1; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.unread !== undefined) {
      reasons.push(token.unread);
      continue;
    }
    if (token.param !== undefined) {
      param = token.param;
      reasons.push("what its callers pass follows its subcommand");
      continue;
    }
    if (!first) {
      first = true;
      if (token.literal !== spec.first) reasons.push(`\`${sub.literal}\` runs only as \`${sub.literal} ${spec.first}\``);
      continue;
    }
    const flag = options ? token.literal ?? token.head : undefined;
    if (flag === "--") {
      options = false;
      continue;
    }
    if (flag !== undefined && flag.startsWith("-")) {
      if (token.literal !== undefined && spec.valued?.includes(token.literal)) {
        if (at + 1 >= tokens.length) reasons.push(`\`${sub.literal} ${flag}\` is given no value`);
        at += 1;
        continue;
      }
      const listed = (token.literal !== undefined && (spec.flags ?? []).includes(token.literal)) || (spec.prefixes ?? []).some((prefix) => flag.startsWith(prefix));
      if (!listed) reasons.push(`\`${sub.literal} ${flag}\` is not on the git allowlist`);
      if (spec.requires?.includes(flag)) required = true;
      continue;
    }
    operands += 1;
  }
  if (!first) reasons.push(`\`${sub.literal}\` runs only as \`${sub.literal} ${spec.first}\``);
  if (!required) reasons.push(`\`${sub.literal}\` runs only with ${spec.requires.map((each) => `\`${each}\``).join(" or ")}`);
  if (spec.operands !== undefined && operands > spec.operands) {
    reasons.push(spec.operands === 0 ? `\`${sub.literal}\` takes no operand` : `\`${sub.literal}\` takes at most one operand`);
  }
  return { reasons, param };
}

/** Every reason a git vector expression fails, over all its forms, and the spawner parameter its callers fill. */
function gitArgumentReasons(expression, owner) {
  const vectors = expression === null ? [[]] : gitVectors(expression, owner);
  const reasons = new Set();
  let param = null;
  for (const tokens of vectors) {
    const read = gitVectorReasons(tokens);
    for (const reason of read.reasons) reasons.add(reason);
    if (read.param !== null) param = read.param;
  }
  return { reasons: [...reasons], param };
}

/** Whether an array literal reads as a destructive git invocation. */
export function destructiveGitArray(elements) {
  const values = elements.map((element) => (ts.isSpreadElement(element) ? undefined : stringValue(element)));
  let at = 0;
  while (at < values.length && typeof values[at] === "string" && values[at].startsWith("-")) {
    at += values[at] === "-c" || values[at] === "-C" ? 2 : 1;
  }
  if (at === 0 && values.length > 0 && values[0] === null) return null;
  const sub = values[at];
  if (typeof sub !== "string") return null;
  const rest = values.slice(at + 1);
  if (DESTRUCTIVE_GIT.has(sub)) return sub;
  if (sub === "reset" && rest.some((value) => RESET_DESTRUCTIVE.has(value))) return `reset ${rest.find((value) => RESET_DESTRUCTIVE.has(value))}`;
  if (sub === "worktree" || sub === "branch") {
    if (rest.length > 0 && typeof rest[0] !== "string") return `${sub} followed by a value not a literal`;
    if (sub === "worktree" && WORKTREE_DESTRUCTIVE.has(rest[0])) return `worktree ${rest[0]}`;
    if (sub === "branch" && rest.some((value) => BRANCH_DESTRUCTIVE.has(value))) return `branch ${rest.find((value) => BRANCH_DESTRUCTIVE.has(value))}`;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Scripts an osascript allowance runs                                         */
/* -------------------------------------------------------------------------- */

function topLevelDeclaration(module, name) {
  for (const statement of module.tree.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && declaration.name.text === name) return declaration;
      }
    }
  }
  return null;
}

function importedFrom(module, name) {
  for (const statement of module.tree.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.name.text === name) {
        return { specifier: statement.moduleSpecifier.text, imported: (element.propertyName ?? element.name).text };
      }
    }
  }
  return null;
}

/**
 * The whole text a script symbol makes, as it runs: a string const's value, or
 * each template a function returns (cooked, or raw under `String.raw`), with
 * every `${CONST}` and `${fn.toString()}` followed into the module and its
 * relative imports, each use expanded where it stands. A template under any
 * other tag is not read, and a symbol that reaches itself is a problem.
 */
export function scriptText(read, absolute, symbol, seen = new Set()) {
  const key = `${absolute}#${symbol}`;
  if (seen.has(key)) return { text: "", problems: [`\`${symbol}\` reaches itself`] };
  seen.add(key);
  try {
    return scriptTextOf(read, absolute, symbol, seen);
  } finally {
    seen.delete(key);
  }
}

function scriptTextOf(read, absolute, symbol, seen) {
  const module = read(absolute);
  let declaration = topLevelDeclaration(module, symbol);
  if (declaration === null) {
    const imported = importedFrom(module, symbol);
    const target = imported !== null && imported.specifier.startsWith(".") ? resolveRelative(absolute, imported.specifier) : null;
    if (target === null) return { text: "", problems: [`\`${symbol}\` is not declared in or imported by ${basename(absolute)}`] };
    return scriptText(read, target, imported.imported, seen);
  }
  if (ts.isFunctionDeclaration(declaration) && !returnsTemplate(declaration)) {
    // A function the script carries as its source (`fn.toString()`).
    return { text: declaration.getText(), problems: [] };
  }
  const templates = [];
  if (ts.isVariableDeclaration(declaration)) {
    if (declaration.initializer === undefined) return { text: "", problems: [`\`${symbol}\` has no value`] };
    // A number carries no code: its digits are its whole text.
    if (isNumericExpression(declaration.initializer)) return { text: declaration.initializer.getText(), problems: [] };
    templates.push(declaration.initializer);
  } else {
    const visit = (node) => {
      if (ts.isReturnStatement(node) && node.expression !== undefined) templates.push(node.expression);
      if (node !== declaration && ts.isFunctionLike(node)) return;
      ts.forEachChild(node, visit);
    };
    visit(declaration);
  }
  const texts = [];
  const problems = [];
  for (const template of templates) {
    const tagged = ts.isTaggedTemplateExpression(template);
    const raw = tagged && collapse(template.tag.getText()) === "String.raw";
    if (tagged && !raw) {
      problems.push(`\`${symbol}\` is a template under a tag this gate cannot read`);
      continue;
    }
    const value = tagged ? template.template : template;
    const piece = (literal) => (raw ? (literal.rawText ?? literal.text) : literal.text);
    const parts = [];
    if (ts.isStringLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)) {
      parts.push(piece(value));
    } else if (ts.isTemplateExpression(value)) {
      parts.push(piece(value.head));
      for (const span of value.templateSpans) {
        let expression = span.expression;
        if (
          ts.isCallExpression(expression) &&
          ts.isPropertyAccessExpression(expression.expression) &&
          expression.expression.name.text === "toString" &&
          expression.arguments.length === 0
        ) {
          expression = expression.expression.expression;
        }
        if (ts.isIdentifier(expression)) {
          const inner = scriptText(read, absolute, expression.text, seen);
          parts.push(inner.text);
          problems.push(...inner.problems);
        } else {
          problems.push(`\`${collapse(span.expression.getText())}\` in \`${symbol}\` cannot be read as source`);
        }
        parts.push(piece(span.literal));
      }
    } else {
      problems.push(`\`${symbol}\` is not a string or template this gate can read whole`);
    }
    texts.push(parts.join(""));
  }
  return { text: texts.join("\n"), problems };
}

function isNumericExpression(node) {
  if (ts.isNumericLiteral(node)) return true;
  if (ts.isParenthesizedExpression(node)) return isNumericExpression(node.expression);
  if (ts.isPrefixUnaryExpression(node)) return isNumericExpression(node.operand);
  if (ts.isBinaryExpression(node)) return isNumericExpression(node.left) && isNumericExpression(node.right);
  return false;
}

function returnsTemplate(declaration) {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isReturnStatement(node) && node.expression !== undefined) {
      const value = ts.isTaggedTemplateExpression(node.expression) ? node.expression.template : node.expression;
      if (ts.isTemplateExpression(value)) found = true;
    }
    if (node !== declaration && ts.isFunctionLike(node)) return;
    ts.forEachChild(node, visit);
  };
  visit(declaration);
  return found;
}

/** What a script holds that an allowance may not run: a word on
 *  SCRIPT_FORBIDDEN, then whatever its language's allowlist does not take. */
export function scriptFindings(text, script) {
  const findings = [];
  for (const [label, pattern] of SCRIPT_FORBIDDEN) {
    if (pattern.test(text)) findings.push(`holds \`${label}\``);
  }
  if (script.language === "jxa") {
    const bound = new Set(script.boundFunctions ?? []);
    for (const match of text.matchAll(/ObjC\.bindFunction\(\s*['"]([^'"]+)['"]/g)) {
      if (!bound.has(match[1])) findings.push(`binds the C function \`${match[1]}\`, which the entry does not list`);
    }
    const frameworks = new Set(script.frameworks ?? []);
    for (const match of text.matchAll(/ObjC\.import\(\s*['"]([^'"]+)['"]/g)) {
      if (!frameworks.has(match[1])) findings.push(`imports \`${match[1]}\`, which the entry does not list`);
    }
    if (/ObjC\.(bindFunction|import)\(\s*[^'"\s]/.test(text)) findings.push("binds or imports by a name not a literal");
    findings.push(...jxaFindings(text, script));
  } else if (script.language === "applescript") {
    findings.push(...appleScriptFindings(text));
  } else {
    findings.push(`is in a language the gate does not read: \`${script.language}\``);
  }
  return findings;
}

/** The AppleScript allowlist, line by line: a run handler taking argv, and
 *  `display notification` with a title, subtitle and sound, each an item of
 *  argv or a plain string. Nothing else, comments and continuations included. */
const APPLESCRIPT_ARGUMENT = String.raw`(?:\(item \d+ of argv\)|"[^"\\]*")`;
const APPLESCRIPT_ALLOWED = Object.freeze([
  /^on run argv$/,
  /^end run$/,
  new RegExp(
    `^display notification ${APPLESCRIPT_ARGUMENT}(?: with title ${APPLESCRIPT_ARGUMENT})?(?: subtitle ${APPLESCRIPT_ARGUMENT})?(?: sound name ${APPLESCRIPT_ARGUMENT})?$`,
  ),
]);

function appleScriptFindings(text) {
  const findings = [];
  for (const written of text.split(/\r\n|\r|\n/)) {
    const line = collapse(written);
    if (line === "" || APPLESCRIPT_ALLOWED.some((pattern) => pattern.test(line))) continue;
    findings.push(`holds \`${line}\`, which the AppleScript allowlist does not take`);
  }
  return findings;
}

/** Names a JXA script may not read: they evaluate code, script an
 *  application, or reach the global object. */
const JXA_REFUSED = new Set(["eval", "Function", "Application", "Library", "Automation", "Path", "Ref", "globalThis"]);
/** Darwin's open(2) flags that write: O_WRONLY, O_RDWR, O_APPEND, O_CREAT, O_TRUNC and O_EXCL. */
const JXA_WRITE_FLAGS = 0x1 | 0x2 | 0x8 | 0x200 | 0x400 | 0x800;

/**
 * The JXA allowlist, read from the script parsed: `ObjC` only as
 * `ObjC.import` and `ObjC.bindFunction`; `$` only as `$.Name`, where Name is
 * a C function the entry binds (called, never held) or a class (or Foundation
 * function) the entry lists, or as the bridge `$(value)`; every member read
 * straight off such a class or bridge is a selector the entry lists; the bound C function `open` only with flags the gate reads as
 * numbers that do not write; none of JXA_REFUSED, and no `constructor`.
 */
function jxaFindings(text, script) {
  const tree = ts.createSourceFile("script.ts", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  if ((tree.parseDiagnostics ?? []).length > 0) return ["does not parse as a script the gate can read"];
  const bound = new Set(script.boundFunctions ?? []);
  const classes = new Set(script.classes ?? []);
  const selectors = new Set(script.selectors ?? []);
  const assigned = assignedNames({ tree });
  const findings = [];
  const say = (finding) => {
    if (!findings.includes(finding)) findings.push(finding);
  };
  const numeric = (expression, seen = new Set()) => {
    if (expression === undefined) return null;
    const node = unwrapExpression(expression);
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarToken) {
      const left = numeric(node.left, seen);
      const right = numeric(node.right, seen);
      return left === null || right === null ? null : left | right;
    }
    if (!ts.isIdentifier(node) || assigned.has(node.text) || seen.has(node.text)) return null;
    seen.add(node.text);
    const declarations = nearestDeclarations(node, node.text);
    if (declarations.length !== 1 || !ts.isVariableDeclaration(declarations[0])) return null;
    return numeric(declarations[0].initializer, seen);
  };
  const selectorsOff = (root, label) => {
    for (let at = root; ; ) {
      const up = at.parent;
      if (ts.isCallExpression(up) && up.expression === at) at = up;
      else if (ts.isPropertyAccessExpression(up) && up.expression === at) {
        if (!selectors.has(up.name.text)) say(`calls \`${up.name.text}\` on \`${label}\`, which the entry does not list`);
        at = up;
      } else {
        if (ts.isElementAccessExpression(up) && up.expression === at) say(`reads a computed member off \`${label}\``);
        break;
      }
    }
  };
  const dollar = (node) => {
    const member = node.parent;
    if (ts.isCallExpression(member) && member.expression === node) {
      selectorsOff(member, "$(...)");
      return;
    }
    if (!ts.isPropertyAccessExpression(member) || member.expression !== node) {
      say("uses `$` other than as `$.Name` or `$(value)`");
      return;
    }
    const name = member.name.text;
    if (bound.has(name)) {
      const call = member.parent;
      if (!ts.isCallExpression(call) || call.expression !== member) say(`holds the C function \`$.${name}\` other than to call it`);
      else if (name === "open") {
        const flags = numeric(call.arguments[1]);
        if (flags === null) say("opens a file with flags the gate cannot read");
        else if ((flags & JXA_WRITE_FLAGS) !== 0) say("opens a file with flags that may write");
      }
      return;
    }
    if (!classes.has(name)) {
      say(`uses \`$.${name}\`, which the entry does not list`);
      return;
    }
    selectorsOff(member, `$.${name}`);
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && readsValue(node)) {
      if (JXA_REFUSED.has(node.text)) say(`uses \`${node.text}\``);
      if (node.text === "$") dollar(node);
      if (node.text === "ObjC") {
        const member = node.parent;
        if (!ts.isPropertyAccessExpression(member) || member.expression !== node) say("uses `ObjC` other than as `ObjC.import` or `ObjC.bindFunction`");
        else if (member.name.text !== "import" && member.name.text !== "bindFunction") say(`uses \`ObjC.${member.name.text}\``);
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "constructor") say("reads `constructor`");
    if (ts.isElementAccessExpression(node) && stringValue(unwrapExpression(node.argumentExpression)) === "constructor") say("reads `constructor`");
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return findings;
}

/** Commands whose script the gate reads, so an entry running one must name it. */
const SCANNED_RUNNERS = new Set(["osascript"]);

/** Whether an expression names a script symbol: the declaration at the top
 *  of the entry's file (or an import of it), through `const`s that hold it,
 *  or a call of it with no arguments. */
function namesSymbol(expression, symbol, scriptFile, seen = new Set()) {
  const node = unwrapExpression(expression);
  if (ts.isCallExpression(node)) return node.arguments.length === 0 && namesSymbol(node.expression, symbol, scriptFile, seen);
  if (!ts.isIdentifier(node)) return false;
  const declarations = nearestDeclarations(node, node.text);
  if (declarations.length !== 1 || seen.has(declarations[0])) return false;
  const [declaration] = declarations;
  seen.add(declaration);
  const file = declaration.getSourceFile().fileName;
  const statement = ts.isVariableDeclaration(declaration) ? declaration.parent?.parent : declaration;
  if (node.text === symbol && file === scriptFile && statement !== undefined && ts.isSourceFile(statement.parent)) return true;
  if (ts.isImportSpecifier(declaration) && (declaration.propertyName ?? declaration.name).text === symbol) {
    const specifier = declaration.parent.parent.parent.moduleSpecifier;
    return ts.isStringLiteral(specifier) && specifier.text.startsWith(".") && resolveRelative(file, specifier.text) === scriptFile;
  }
  if (
    ts.isVariableDeclaration(declaration) &&
    ts.isVariableDeclarationList(declaration.parent) &&
    (declaration.parent.flags & ts.NodeFlags.Const) !== 0 &&
    declaration.initializer !== undefined
  ) {
    return namesSymbol(declaration.initializer, symbol, scriptFile, seen);
  }
  return false;
}

/** Whether a script runner's call passes its entry's script, once, at `-e`:
 *  its arguments an array literal whose leading options are `-e` with the
 *  script and `-l` with a literal language, before the script's own argv. */
function scriptArgumentProblems(site, script, scriptFile) {
  const call = site.node;
  const where = `${site.file}:${lineOf(site.module, call)}`;
  const args = call.arguments[1] === undefined ? undefined : unwrapExpression(call.arguments[1]);
  if (args === undefined || !ts.isArrayLiteralExpression(args)) return [`its arguments at ${where} are not an array literal, so the script it passes cannot be read`];
  const scripts = [];
  for (let at = 0; at < args.elements.length; ) {
    const element = args.elements[at];
    if (ts.isSpreadElement(element)) return [`it spreads arguments before its script at ${where}`];
    const option = stringValue(element);
    if (option === null || !option.startsWith("-")) break;
    if (option === "-e") scripts.push(args.elements[at + 1]);
    else if (option === "-l") {
      if (stringValue(args.elements[at + 1]) === null) return [`it passes \`-l\` a language that is not a literal at ${where}`];
    } else return [`it passes the option \`${option}\`, which the gate does not read, at ${where}`];
    at += 2;
  }
  if (scripts.length === 0) return [`it passes no script with \`-e\` at ${where}`];
  if (scripts.length > 1) return [`it passes \`-e\` more than once at ${where}`];
  if (scripts[0] === undefined || ts.isSpreadElement(scripts[0]) || !namesSymbol(scripts[0], script.symbol, scriptFile)) {
    return [`the script it passes at ${where} is not \`${script.symbol}\``];
  }
  return [];
}

/* -------------------------------------------------------------------------- */
/* The check                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Whether a declared signal's function is called only where its entry's
 * `callers` list: each caller keyed by its function, the call's text, and how
 * each local name its arguments read is declared (as a removal's path is). A
 * function the gate cannot list the callers of fails: one that is exported,
 * held or passed other than to be called, or is not a function declaration or
 * a `const` holding an arrow or function expression (a method, say).
 */
function signalCallerProblems(sites, listed, what = "signal") {
  const problems = [];
  const callers = [];
  const done = new Set();
  let named = null;
  let unreadable = false;
  for (const site of sites) {
    const fn = enclosingFunction(site.node);
    if (fn.node === null || done.has(fn.node)) continue;
    done.add(fn.node);
    named = fn.name;
    const holder = fn.node.parent;
    const declaration = ts.isFunctionDeclaration(fn.node)
      ? fn.node
      : (ts.isArrowFunction(fn.node) || ts.isFunctionExpression(fn.node)) &&
          ts.isVariableDeclaration(holder) &&
          ts.isIdentifier(holder.name) &&
          ts.isVariableDeclarationList(holder.parent) &&
          (holder.parent.flags & ts.NodeFlags.Const) !== 0
        ? holder
        : null;
    if (declaration === null) {
      problems.push(`its ${what} is in \`${fn.name}\`, whose callers the gate cannot read`);
      unreadable = true;
      continue;
    }
    if ((ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Export) !== 0) {
      problems.push(`its function \`${fn.name}\` is exported, so its callers cannot be read`);
      unreadable = true;
      continue;
    }
    const visit = (node) => {
      if (ts.isIdentifier(node) && node.text === fn.name && readsValue(node) && nearestDeclarations(node, node.text).includes(declaration)) {
        const { value, holder: use } = climb(node);
        if (ts.isCallExpression(use) && use.expression === value) {
          const declared = pathDeclarations(use.arguments);
          callers.push(`${enclosingFunction(use).name}::${collapse(use.getText())}${declared.length === 0 ? "" : ` [${declared.join("; ")}]`}`);
        } else {
          problems.push(`its function \`${fn.name}\` is used other than by a call at ${site.file}:${lineOf(site.module, node)}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(site.module.tree);
  }
  if (unreadable) return problems;
  const remaining = Array.isArray(listed) ? [...listed] : [];
  for (const caller of callers.sort()) {
    const at = remaining.indexOf(caller);
    if (at >= 0) remaining.splice(at, 1);
    else problems.push(`its function \`${named}\` is called as \`${caller}\`, which its entry's callers do not list`);
  }
  for (const caller of remaining) problems.push(`its entry lists the caller \`${caller}\`, which does not call \`${named ?? "its function"}\``);
  return problems;
}

function lineOf(module, node) {
  return module.tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
}

/**
 * Run every rule over a tree. Returns the findings (keyed for the acceptance
 * file), the git spawners seen, and the problems that fail whatever the file
 * says.
 */
/**
 * Every way a module signals that rule A reads, each with its detail: a
 * direct call of `process.kill` or an imported `kill` (a signal-0 probe sends
 * none), any `.kill(` call, any other read of `kill` (through brackets,
 * held, `.call`, `.bind`, passed on, or destructured off `process`), any
 * read of `process.abort`, and a member of `process` read by a name the gate
 * cannot read. `process` is the global, `globalThis.process`, or the
 * default or namespace import of `node:process`.
 */
function signalReads(module, bindings) {
  const { named, isProcess } = processReading(module);
  const abortNames = new Set([...named].filter(([, { imported }]) => imported === "abort").map(([local]) => local));
  // `process` itself, as a value: the global (not a local of that name), an import of node:process, or the global object's.
  const isProcessValue = (node) => {
    if (ts.isIdentifier(node)) {
      if (!readsValue(node)) return false;
      const parent = node.parent;
      const memberName = ts.isPropertySignature(parent) || ts.isMethodSignature(parent) || ts.isEnumMember(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent);
      return !(memberName && parent.name === node) && isProcess(node);
    }
    return (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && isProcess(node) && !ts.isIdentifier(node);
  };
  // Through parentheses, `as`, `satisfies`, `!` and `<T>`: the expression a value is used as.
  const wrapped = (node) => {
    let at = node;
    while (
      ts.isParenthesizedExpression(at.parent) ||
      (ts.isAsExpression(at.parent) && at.parent.expression === at) ||
      (ts.isSatisfiesExpression(at.parent) && at.parent.expression === at) ||
      ts.isNonNullExpression(at.parent) ||
      ts.isTypeAssertionExpression(at.parent)
    ) {
      at = at.parent;
    }
    return at;
  };
  // An object or array literal that is the target of a destructuring assignment, at any depth.
  const isAssignmentTarget = (literal) => {
    let at = literal;
    for (;;) {
      const up = at.parent;
      if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken) return up.left === at;
      if (ts.isForOfStatement(up) || ts.isForInStatement(up)) return up.initializer === at;
      if (ts.isPropertyAssignment(up) && up.initializer === at) at = up.parent;
      else if ((ts.isShorthandPropertyAssignment(up) || ts.isSpreadAssignment(up) || ts.isSpreadElement(up)) && up.parent !== undefined) at = up.parent;
      else if (ts.isArrayLiteralExpression(up) || ts.isParenthesizedExpression(up)) at = up;
      else return false;
    }
  };
  // The variable declaration a binding pattern belongs to, if any.
  const patternDeclaration = (element) => {
    let at = element.parent;
    while (at !== undefined && (ts.isObjectBindingPattern(at) || ts.isArrayBindingPattern(at) || ts.isBindingElement(at))) at = at.parent;
    return at !== undefined && ts.isVariableDeclaration(at) ? at : null;
  };
  const isProbe = (call) => {
    const signal = call.arguments[1];
    return signal !== undefined && ts.isNumericLiteral(signal) && Number(signal.text) === 0;
  };
  const isCalled = (node) => ts.isCallExpression(node.parent) && node.parent.expression === node;
  const reads = [];
  const seen = new Set();
  const report = (node, detail) => {
    if (seen.has(node)) return;
    seen.add(node);
    reads.push([node, detail]);
  };
  const ABORT = "calls `process.abort`, which signals this process";
  const KILL_ALIAS = "reads `_kill`, the process binding `process.kill` signals through";
  const COMPUTED_KEY = "takes a member by a computed key the gate cannot read, by destructuring";
  for (const { imported, element } of named.values()) if (imported === "_kill") report(element, KILL_ALIAS);
  const visit = (node) => {
    if (isProcessValue(node)) {
      // `process` used other than as the object of a member read: what it is given to cannot be read.
      const at = wrapped(node);
      const up = at.parent;
      const member = (ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === at;
      if (!member && !ts.isTypeOfExpression(up)) {
        if (ts.isVariableDeclaration(up) && up.initializer === at) {
          report(up, ts.isIdentifier(up.name) ? "holds `process` in another name" : "destructures `process`");
        } else if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.right === at) {
          const target = unwrapExpression(up.left);
          report(up, ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target) ? "destructures `process`" : "holds `process` in another name");
        } else if ((ts.isCallExpression(up) || ts.isNewExpression(up)) && up.arguments?.includes(at)) {
          report(up, `passes \`process\` to a function (\`${collapse(up.expression.getText())}\`)`);
        } else {
          report(at, "holds `process` in a value the gate does not follow");
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "_kill") {
      report(useOf(node), KILL_ALIAS);
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "kill") {
      if (!isCalled(node)) report(useOf(node), "reads `kill` other than to call it");
      else if (!isProcess(node.expression)) report(node.parent, "calls `.kill(`");
      else if (!isProbe(node.parent)) report(node.parent, "sends a signal");
    } else if (ts.isPropertyAccessExpression(node) && node.name.text === "abort" && isProcess(node.expression)) {
      report(useOf(node), ABORT);
    } else if (ts.isElementAccessExpression(node)) {
      const member = stringValue(unwrapExpression(node.argumentExpression));
      if (member === "_kill") report(useOf(node), KILL_ALIAS);
      else if (member === "kill") report(useOf(node), isCalled(node) ? "calls `kill` through brackets" : "reads `kill` other than to call it");
      else if (member === "abort" && isProcess(node.expression)) report(useOf(node), ABORT);
      else if (member === null && isProcess(node.expression)) report(useOf(node), "reads a member of `process` the gate cannot name");
    } else if (ts.isIdentifier(node) && readsValue(node) && bindings.named.get(node.text)?.kind === "kill") {
      if (!isCalled(node)) report(useOf(node), "reads `kill` other than to call it");
      else if (!isProbe(node.parent)) report(node.parent, "sends a signal");
    } else if (ts.isIdentifier(node) && readsValue(node) && abortNames.has(node.text)) {
      report(useOf(node), ABORT);
    } else if (ts.isBindingElement(node)) {
      // `kill` or `_kill` taken by destructuring, by a plain, quoted or computed literal key, in a declaration, a parameter or nested, whatever it comes off; a computed key the gate cannot read may be either.
      const key = destructuredKey(node.propertyName ?? node.name);
      const declaration = patternDeclaration(node);
      const offProcess = declaration !== null && declaration.initializer !== undefined && isProcess(declaration.initializer);
      if (key === undefined && !offProcess) report(node, COMPUTED_KEY);
      else if (KILL_NAMES.has(key)) report(node, `takes \`${key}\` by destructuring`);
    } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent) && isAssignmentTarget(node.parent)) {
      const key = destructuredKey(node.name);
      if (key === undefined) report(node, COMPUTED_KEY);
      else if (KILL_NAMES.has(key)) report(node, `takes \`${key}\` by destructuring`);
    }
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return reads;
}

export function actionsBoundaryFindings({ repositoryRoot: given = REPO_ROOT } = {}) {
  const repositoryRoot = canonicalRoot(given);
  const outer = canonicalRun;
  canonicalRun = { root: repositoryRoot, listings: new Map() };
  try {
    return findingsIn(repositoryRoot);
  } finally {
    canonicalRun = outer;
  }
}

/**
 * Every re-export of a binding of RUNNER_REMOVALS in a module: `export ...
 * from` one of them (a type alone excepted), and a binding imported from one
 * (or a `const` holding such a binding) named in `export { }`, as the
 * default, or passed on as a value in an exported variable's initializer or the
 * default's expression. Passed on means used other than as a call's callee or
 * argument (what is exported is the call's result), the object of a member
 * read, or an operand of an operator that does not yield it. Each is { node,
 * what }.
 */
function runnerReexports(repositoryRoot, module, runnerRemovals, name, functionsOf) {
  const found = [];
  const removalTarget = (specifier) => {
    const text = stringValue(specifier);
    if (text === null) return null;
    const target = resolveSpecifier(repositoryRoot, module.absolute, text);
    return runnerRemovals.has(target) ? target : null;
  };
  const held = new Map();
  // Each function those modules export, as each import binding holds it: one, or a namespace of them.
  const values = new Map();
  for (const statement of module.tree.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined && !statement.isTypeOnly) {
      const target = removalTarget(statement.moduleSpecifier);
      if (target === null) continue;
      const from = name(target);
      const clause = statement.exportClause;
      if (clause === undefined) found.push({ node: statement, phrase: `re-exports everything ${from} exports` });
      else if (ts.isNamespaceExport(clause)) found.push({ node: statement, phrase: `re-exports ${from} as \`${clause.name.text}\`` });
      else for (const element of clause.elements) if (!element.isTypeOnly) found.push({ node: statement, phrase: `re-exports \`${(element.propertyName ?? element.name).text}\` of ${from}` });
    }
    if (ts.isImportDeclaration(statement) && statement.importClause !== undefined && !statement.importClause.isTypeOnly) {
      const target = removalTarget(statement.moduleSpecifier);
      if (target === null) continue;
      const from = name(target);
      const functions = functionsOf(target);
      const clause = statement.importClause;
      if (clause.name !== undefined) {
        held.set(clause, `the default of ${from}`);
        values.set(clause, { what: `the default of ${from}` });
      }
      const named = clause.namedBindings;
      if (named !== undefined && ts.isNamespaceImport(named)) {
        held.set(named, from);
        values.set(named, { from, functions });
      }
      if (named !== undefined && ts.isNamedImports(named)) {
        for (const element of named.elements) {
          if (element.isTypeOnly) continue;
          const imported = (element.propertyName ?? element.name).text;
          held.set(element, `\`${imported}\` of ${from}`);
          if (imported === "default" || functions.has(imported)) values.set(element, { what: `\`${imported}\` of ${from}` });
        }
      }
    }
  }
  // A function of theirs anywhere but a call's callee, a namespace of theirs other than to read a member by a name the gate reads, and an `import()` of either.
  const reported = new Set(found.map((item) => item.node));
  const passes = [];
  const pass = (node, phrase) => {
    if (reported.has(node)) return;
    reported.add(node);
    passes.push({ node, phrase });
  };
  const outward = (node) => {
    let at = node;
    while (
      ts.isParenthesizedExpression(at.parent) ||
      (ts.isAsExpression(at.parent) && at.parent.expression === at) ||
      (ts.isSatisfiesExpression(at.parent) && at.parent.expression === at) ||
      ts.isNonNullExpression(at.parent) ||
      ts.isTypeAssertionExpression(at.parent)
    ) {
      at = at.parent;
    }
    return at;
  };
  const isCallee = (node) => {
    const at = outward(node);
    return (ts.isCallExpression(at.parent) || ts.isNewExpression(at.parent)) && at.parent.expression === at;
  };
  const valueOf = (identifier) => {
    for (const declaration of nearestDeclarations(identifier, identifier.text)) if (values.has(declaration)) return values.get(declaration);
    return null;
  };
  const scanValues = (node) => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = node.arguments[0] === undefined ? null : removalTarget(node.arguments[0]);
      if (target !== null) pass(node, `loads ${name(target)} by \`import()\`, whose functions the gate does not hold`);
    }
    if (ts.isIdentifier(node) && readsValue(node) && !ts.isExportSpecifier(node.parent) && values.size > 0) {
      const value = valueOf(node);
      if (value !== null && value.functions === undefined && !isCallee(node)) pass(node, `holds ${value.what} other than to call it`);
      if (value !== null && value.functions !== undefined) {
        const at = outward(node);
        const up = at.parent;
        const member = (ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === at ? (ts.isPropertyAccessExpression(up) ? up.name.text : stringValue(unwrapExpression(up.argumentExpression))) : null;
        if (member === null) pass(node, `holds ${value.from} as a namespace other than to read a member by a name the gate reads`);
        else if ((member === "default" || value.functions.has(member)) && !isCallee(up)) pass(up, `holds \`${member}\` of ${value.from} other than to call it`);
      }
    }
    ts.forEachChild(node, scanValues);
  };
  scanValues(module.tree);
  if (held.size === 0) return [...found, ...passes];
  const holding = (identifier) => {
    for (const declaration of nearestDeclarations(identifier, identifier.text)) if (held.has(declaration)) return held.get(declaration);
    return null;
  };
  // A `const` that holds a held binding holds it too, followed until nothing more is added.
  const constants = [];
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined && ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0) constants.push(node);
    ts.forEachChild(node, collect);
  };
  collect(module.tree);
  for (let grew = true; grew; ) {
    grew = false;
    for (const declaration of constants) {
      if (held.has(declaration)) continue;
      const value = unwrapExpression(declaration.initializer);
      const what = ts.isIdentifier(value) ? holding(value) : null;
      if (what !== null) {
        held.set(declaration, `\`${declaration.name.text}\`, which holds ${what}`);
        grew = true;
      }
    }
  }
  const YIELDING = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken, ts.SyntaxKind.CommaToken]);
  const passedOn = (identifier) => {
    let at = identifier;
    while (ts.isParenthesizedExpression(at.parent) || ts.isAsExpression(at.parent) || ts.isSatisfiesExpression(at.parent) || ts.isNonNullExpression(at.parent) || ts.isTypeAssertionExpression(at.parent)) at = at.parent;
    const up = at.parent;
    if ((ts.isPropertyAccessExpression(up) || ts.isElementAccessExpression(up)) && up.expression === at) return false;
    if (ts.isCallExpression(up) || ts.isNewExpression(up) || ts.isTaggedTemplateExpression(up)) return false;
    if (ts.isTypeOfExpression(up) || ts.isVoidExpression(up) || ts.isDeleteExpression(up) || ts.isPrefixUnaryExpression(up) || ts.isPostfixUnaryExpression(up) || ts.isTemplateSpan(up)) return false;
    if (ts.isBinaryExpression(up) && !YIELDING.has(up.operatorToken.kind)) return false;
    return true;
  };
  const scan = (root) => {
    const visit = (node) => {
      if (ts.isIdentifier(node) && readsValue(node) && passedOn(node)) {
        const what = holding(node);
        if (what !== null) found.push({ node, phrase: `re-exports ${what}` });
      }
      ts.forEachChild(node, visit);
    };
    visit(root);
  };
  for (const statement of module.tree.statements) {
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier === undefined && !statement.isTypeOnly && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue;
        const local = element.propertyName ?? element.name;
        const what = ts.isIdentifier(local) ? holding(local) : null;
        if (what !== null) found.push({ node: statement, phrase: `re-exports ${what}` });
      }
    }
    if (ts.isExportAssignment(statement)) scan(statement.expression);
    if (ts.isVariableStatement(statement) && statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const declaration of statement.declarationList.declarations) if (declaration.initializer !== undefined) scan(declaration.initializer);
    }
  }
  // A re-export the scan above found is reported once, as a re-export.
  const reexported = new Set(found.map((item) => item.node));
  return [...found, ...passes.filter((item) => !reexported.has(item.node))];
}

/**
 * Every tsconfig or jsconfig the collector's publish build may read, by
 * repository path: each one under packages/collector (not node_modules or
 * dist), since esbuild reads the nearest one to each file it bundles; the
 * nearest in a folder above it, up to the repository root, when the package has
 * none of its own; and what each of those extends. A problem for each that sets
 * an ALIAS_OPTIONS setting, cannot be read, or extends what the gate cannot
 * read.
 */
function tsconfigProblems(repositoryRoot, display) {
  const problems = [];
  const root = resolve(repositoryRoot, COLLECTOR_ROOT);
  const configs = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (CONFIG_NAMES.has(entry.name) && (entry.isFile() || entry.isSymbolicLink())) configs.push(full);
      else if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== "dist") visit(full);
    }
  };
  if (existsSync(root)) visit(root);
  if (!configs.some((config) => dirname(config) === root)) {
    for (let at = dirname(root); ; at = dirname(at)) {
      const near = [...CONFIG_NAMES].map((each) => join(at, each)).filter((each) => existsSync(each));
      if (near.length > 0 || at === repositoryRoot || dirname(at) === at) {
        configs.push(...near);
        break;
      }
    }
  }
  const seen = new Set();
  const read = (path) => {
    if (seen.has(path)) return;
    seen.add(path);
    const { config, error } = ts.readConfigFile(path, (each) => readFileSync(each, "utf8"));
    if (error !== undefined || config === null || typeof config !== "object") {
      problems.push(`${display(path)} cannot be read as a tsconfig, so the gate cannot tell what the collector's publish build (esbuild, ${COLLECTOR_BUILD}) resolves`);
      return;
    }
    const options = config.compilerOptions !== null && typeof config.compilerOptions === "object" ? config.compilerOptions : {};
    for (const key of ALIAS_OPTIONS) {
      if (options[key] !== undefined) problems.push(`${display(path)} sets \`compilerOptions.${key}\`, which the collector's publish build (esbuild, ${COLLECTOR_BUILD}) reads to resolve an import by a name the gate does not follow`);
    }
    const parents = config.extends === undefined ? [] : Array.isArray(config.extends) ? config.extends : [config.extends];
    for (const parent of parents) {
      if (typeof parent !== "string" || !(parent.startsWith("./") || parent.startsWith("../") || isAbsolute(parent))) {
        problems.push(`${display(path)} extends \`${String(parent)}\`, which the gate does not read`);
        continue;
      }
      const target = [resolve(dirname(path), parent), resolve(dirname(path), `${parent}.json`)].find((each) => existsSync(each));
      if (target === undefined) problems.push(`${display(path)} extends \`${parent}\`, which is missing`);
      else read(target);
    }
  };
  for (const config of configs.sort()) read(config);
  return problems;
}

/**
 * Whether only runCapture adds to the capture module's LIVE_GROUPS, the set
 * killLiveToolGroups signals on exit: its module-level `const`, not exported,
 * used only by an `.add(` call inside runCapture (at any depth), a delete, a
 * test, a count, a clear, or a `for ... of`. What runCapture adds is not read.
 */
function liveGroupsProblems(module, name) {
  const problems = [];
  const declaration = module.tree.statements
    .filter((statement) => ts.isVariableStatement(statement))
    .flatMap((statement) => statement.declarationList.declarations.map((each) => ({ statement, each })))
    .find(({ each }) => ts.isIdentifier(each.name) && each.name.text === LIVE_GROUPS);
  if (declaration === undefined) return problems;
  const where = (node) => `${name(module.absolute)}:${lineOf(module, node)} (${enclosingFunction(node).name})`;
  if (declaration.statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
    problems.push(`${where(declaration.each)} exports \`${LIVE_GROUPS}\`, so what adds to it cannot be read`);
  }
  const capture = module.tree.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === CAPTURE_FUNCTION);
  const insideCapture = (node) => {
    for (let at = node.parent; at !== undefined; at = at.parent) if (at === capture) return true;
    return false;
  };
  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === LIVE_GROUPS && node !== declaration.each.name && readsValue(node) && nearestDeclarations(node, node.text).includes(declaration.each)) {
      const up = node.parent;
      const member = ts.isPropertyAccessExpression(up) && up.expression === node ? up.name.text : null;
      const called = member !== null && ts.isCallExpression(up.parent) && up.parent.expression === up;
      const iterated = ts.isForOfStatement(up) && up.expression === node;
      if (member === "add" && called) {
        if (!insideCapture(node)) problems.push(`${where(node)} adds to \`${LIVE_GROUPS}\` outside ${CAPTURE_FUNCTION}, so killLiveToolGroups may signal a group ${CAPTURE_FUNCTION} did not spawn`);
      } else if (!iterated && !(member !== null && LIVE_GROUP_READS.has(member) && (called || member === "size"))) {
        problems.push(`${where(node)} uses \`${LIVE_GROUPS}\` other than ${CAPTURE_FUNCTION}'s add, a delete, a test, a count or an iteration, so what adds to it cannot be read`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(module.tree);
  return problems;
}

function findingsIn(repositoryRoot) {
  const sourceRoot = resolve(repositoryRoot, SOURCE_ROOT);
  const read = createReader(repositoryRoot);
  const name = (absolute) => posixPath(relative(sourceRoot, absolute));
  const display = (absolute) => posixPath(relative(repositoryRoot, absolute));
  const findings = [];
  const problems = [];
  const add = (kind, module, fn, node, detail, text = collapse(node.getText()), commands = null) => {
    findings.push({
      key: `${kind}::${name(module.absolute)}::${fn}::${text}`,
      detail: `${name(module.absolute)}:${lineOf(module, node)} (${fn}) ${detail}`,
      file: name(module.absolute),
      function: fn,
      node,
      module,
      commands,
    });
  };

  // Rule A.
  const roots = ROOTS.map((root) => resolve(sourceRoot, root));
  for (const root of roots) if (!existsSync(root)) problems.push(`root ${display(root)} is missing`);
  problems.push(...tsconfigProblems(repositoryRoot, display));
  const daemons = walkReach(repositoryRoot, read, roots.filter((root) => existsSync(root)).map(canonicalFile));
  for (const floor of REACH_FLOOR) {
    if (!daemons.parent.has(canonicalFile(resolve(sourceRoot, floor)))) {
      problems.push(`the daemons' walk no longer reaches ${SOURCE_ROOT}/${floor}, so it has gone blind somewhere`);
    }
  }
  for (const blind of daemons.problems) {
    const module = read(blind.file);
    add("reach-blind", module, enclosingFunction(blind.node).name, blind.node, `the daemons reach ${blind.detail}; the walk cannot see past it`);
  }
  for (const runnerModule of RUNNER_MODULES) {
    const absolute = canonicalFile(resolve(sourceRoot, runnerModule));
    if (!daemons.parent.has(absolute)) continue;
    findings.push({
      key: `reach::${runnerModule}`,
      detail: `the daemons reach the runner's action module: ${chainOf(daemons.parent, absolute, name)}`,
    });
  }
  for (const file of daemons.parent.keys()) {
    const module = read(file);
    const bindings = moduleBindings(repositoryRoot, module);
    for (const [node, detail] of signalReads(module, bindings)) add("signal", module, enclosingFunction(node).name, node, `${detail}, in the daemons' reach`);
  }

  // The runner's modules: under src/actions, reached from the runner's entry, not by the daemons.
  const runnerEntry = canonicalFile(resolve(sourceRoot, RUNNER_ENTRY));
  const runnerSet = new Set();
  if (existsSync(runnerEntry)) {
    const actionsFolder = canonicalFile(resolve(sourceRoot, RUNNER_FOLDER));
    const runner = walkReach(repositoryRoot, read, [runnerEntry], (target) => target.startsWith(actionsFolder + sep));
    for (const file of runner.parent.keys()) if (!daemons.parent.has(file)) runnerSet.add(file);
  }

  // Rules B and C, and git, everywhere else in the collector, its sdk, and the types package.
  const gitSpawners = new Map();
  const gitSpawns = [];
  const scanned = [sourceRoot, resolve(repositoryRoot, SDK_ROOT), resolve(repositoryRoot, TYPES_ROOT)].map(listSources);
  for (const link of scanned.flatMap((each) => each.links)) problems.push(`${display(link)} is a symbolic link, which the gate does not read through`);
  const runnerRemovals = new Set(RUNNER_REMOVALS.map((each) => canonicalFile(resolve(sourceRoot, each))));
  const removalFunctions = new Map();
  const functionsOf = (target) => {
    if (!removalFunctions.has(target)) removalFunctions.set(target, existsSync(target) ? exportedFunctions(read(target)) : new Set());
    return removalFunctions.get(target);
  };
  const captureFile = canonicalFile(resolve(sourceRoot, CAPTURE_MODULE));
  if (existsSync(captureFile)) problems.push(...liveGroupsProblems(read(captureFile), name));
  for (const file of scanned.flatMap((each) => each.files)) {
    // Refused wherever it is, the runner's set and the removal modules included.
    for (const { node, phrase } of runnerReexports(repositoryRoot, read(file), runnerRemovals, name, functionsOf)) {
      problems.push(`${name(file)}:${lineOf(read(file), node)} (${enclosingFunction(node).name}) ${phrase}, the runner's own removal, which no module may pass on`);
    }
    if (runnerSet.has(file)) continue;
    const module = read(file);
    const bindings = moduleBindings(repositoryRoot, module);
    const { edges, blind } = moduleEdges(module);
    // In the daemons' reach, rule A already fails the import (`reach::`).
    const intoRunner = daemons.parent.has(file) ? [] : edges.filter((edge) => !edge.specifier.startsWith("#") && runnerRemovals.has(resolveSpecifier(repositoryRoot, file, edge.specifier)));
    for (const edge of intoRunner.sort((a, b) => a.node.getStart() - b.node.getStart())) {
      add("runner-import", module, enclosingFunction(edge.node).name, edge.node, "imports the runner's own removal from outside the runner, past its checks");
    }
    const escapes = escapedReferences(bindings, module);
    const { aliases, unfollowed, shapes } = followEscapes(bindings, module, escapes);
    for (const escape of escapes) {
      const held = `${collapse(escape.getText())}${shapes.get(escape)}`;
      add("escape", module, enclosingFunction(escape).name, escape, `holds a removal or spawn API as a value (${held})`, held);
    }
    for (const use of unfollowed) {
      add("escape", module, enclosingFunction(use.node).name, use.node, `passes on \`${use.name}\`: ${use.why}`, `${use.name}: ${use.why}`);
    }
    const made = madePaths(bindings, module, aliases);
    const visit = (node) => {
      if (ts.isArrayLiteralExpression(node)) {
        const destructive = destructiveGitArray(node.elements);
        if (destructive !== null) add(GIT_FINDING, module, enclosingFunction(node).name, node, `names the destructive git subcommand \`${destructive}\``);
      }
      if (ts.isCallExpression(node)) {
        const callee = callTarget(bindings, aliases, node);
        const fn = enclosingFunction(node);
        const removalKey = (paths) => {
          const declared = pathDeclarations(paths);
          return declared.length === 0 ? collapse(node.getText()) : `${collapse(node.getText())} [${declared.join("; ")}]`;
        };
        if (callee?.kind === "fs" && REMOVALS.has(callee.api)) {
          const [source, destination] = node.arguments;
          const removes = RENAMES.has(callee.api) ? [source, destination] : [source];
          const where = nearestFunction(node);
          const allMade = removes.every((path) => path !== undefined && madeBefore(made, where, path.getText(), node.pos));
          const replace = RENAMES.has(callee.api) && source !== undefined && madeBefore(made, where, source.getText(), node.pos);
          if (!allMade) {
            const detail = replace ? "renames a path it made onto one no entry declares a Seorak path" : `calls \`${callee.api}\` on a path this function did not make`;
            add("removal", module, fn.name, node, detail, removalKey(removes));
          }
        }
        // A `.truncate(` that is no fs API may be a FileHandle's: made here only on a handle opened with `x`.
        if (callee === null && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "truncate") {
          const receiver = unwrapExpression(node.expression.expression);
          const declaration = ts.isIdentifier(receiver) ? nearestDeclarations(receiver, receiver.text) : [];
          const opened = declaration.length === 1 && ts.isVariableDeclaration(declaration[0]) && declaration[0].initializer !== undefined ? unwrapExpression(declaration[0].initializer) : null;
          const call = opened !== null && ts.isAwaitExpression(opened) ? unwrapExpression(opened.expression) : opened;
          const opener = call !== null && ts.isCallExpression(call) ? callTarget(bindings, aliases, call) : null;
          const exclusive = opener?.kind === "fs" && OPEN_MAKERS.has(opener.api) && createsExclusively(opener.api, call) && !readsRebound(receiver);
          if (!exclusive) add("removal", module, fn.name, node, "calls `.truncate(`, which may be a FileHandle's, on a file this function did not make", removalKey([receiver]));
        }
        if (callee?.kind === "spawn") {
          // runCapture's own inner spawn runs what its callers pass, whose commands are checked at their calls; its options are checked here.
          const inCapture = name(file) === CAPTURE_MODULE && fn.name === CAPTURE_FUNCTION && callee.api !== CAPTURE_FUNCTION;
          const reasons = [];
          if (ALWAYS_SHELL.has(callee.api)) reasons.push(`\`${callee.api}\` always runs a shell`);
          if (callee.api === "fork") reasons.push("`fork` runs a script");
          reasons.push(...optionReasons(node, callee.api));
          const commands = inCapture ? { values: [], unread: [] } : commandSet(node.arguments[0]);
          if (!inCapture) reasons.push(...commandReasons(commands, callee.api, node));
          if (commands.values.some((value) => toolName(value) === "git")) {
            const spawner = `${name(file)}::${fn.name}`;
            if (!gitSpawners.has(spawner)) gitSpawners.set(spawner, { file: name(file), function: fn.name, module, node });
            if (!ALWAYS_SHELL.has(callee.api) && callee.api !== "fork") gitSpawns.push({ module, fn, call: node });
          }
          if (reasons.length > 0) add("spawn", module, fn.name, node, reasons.join("; "), spawnKeyText(node, reasons), commands);
          // A spawn passing by the allowlist alone, whose absolute command is another tool on this machine.
          else if (PROGRAM_SPAWNS.has(callee.api) && !inCapture) {
            for (const value of commands.values.filter((each) => isAbsolute(each) && existsSync(each))) {
              const real = realpathSync.native(value);
              if (toolName(real) !== toolName(value) && !READ_ONLY_TOOLS.has(toolName(real))) {
                problems.push(`${name(file)}:${lineOf(module, node)} (${fn.name}) runs \`${value}\`, which resolves on this machine to \`${basename(real)}\`, not a listed read-only tool`);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(module.tree);

    // fs and child_process reached other than by a static import, which the rules above do not read. In the daemons' reach rule A reports the loaders.
    const reached = daemons.parent.has(file);
    const hidden = reached ? [] : blind.map((item) => ({ node: item.node, detail: `reaches ${item.detail}, which rules B and C do not follow` }));
    const BUILTINS = new Set([...FS_MODULES, ...FS_PROMISES_MODULES, ...CHILD_PROCESS_MODULES]);
    for (const statement of module.tree.statements) {
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier !== undefined && BUILTINS.has(stringValue(statement.moduleSpecifier))) {
        hidden.push({ node: statement, detail: `re-exports \`${stringValue(statement.moduleSpecifier)}\`, which rules B and C do not follow` });
      }
      // runCapture re-exported is called under a name rule C does not read.
      if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.moduleSpecifier !== undefined && stringValue(statement.moduleSpecifier)?.startsWith(".")) {
        const target = resolveSpecifier(repositoryRoot, file, stringValue(statement.moduleSpecifier));
        const named = statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause) ? statement.exportClause.elements : null;
        const carries = named === null || named.some((element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === CAPTURE_FUNCTION);
        if (target === captureFile && carries) hidden.push({ node: statement, detail: `re-exports \`${CAPTURE_FUNCTION}\`, which rule C does not follow` });
      }
    }
    for (const edge of edges) {
      if (ts.isCallExpression(edge.node) && BUILTINS.has(edge.specifier)) {
        hidden.push({ node: edge.node, detail: `imports \`${edge.specifier}\` other than statically, which rules B and C do not read` });
      }
    }
    for (const item of hidden.sort((a, b) => a.node.getStart() - b.node.getStart())) add("load-blind", module, enclosingFunction(item.node).name, item.node, item.detail);
  }

  // S9: each git spawn's own vector, then every call of a spawner whose vector its callers fill.
  const gitKey = (node, reasons) => `${collapse(node.getText())} [${[...reasons].sort().join("; ")}]`;
  const spawnersByFile = new Map();
  const tracked = new Map();
  for (const spawn of gitSpawns) {
    const second = spawn.call.arguments[1];
    const node = second === undefined ? null : unwrapExpression(second);
    const vector = node === null || ts.isObjectLiteralExpression(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node) ? null : second;
    const owner = spawn.fn.node;
    const { reasons, param } = gitArgumentReasons(vector, owner);
    if (reasons.length > 0) add("git-args", spawn.module, spawn.fn.name, spawn.call, reasons.join("; "), gitKey(spawn.call, reasons));
    if (param === null) continue;
    const declaration = ts.isFunctionDeclaration(owner) ? owner : owner !== null && ts.isVariableDeclaration(owner.parent) ? owner.parent : null;
    const index = owner.parameters.findIndex((parameter) => ts.isIdentifier(parameter.name) && parameter.name.text === param);
    if (declaration === null || !ts.isIdentifier(declaration.name)) {
      add("git-args", spawn.module, spawn.fn.name, spawn.call, "it spawns git with what its callers pass, in a function the gate cannot follow to its callers", gitKey(spawn.call, ["its callers cannot be followed"]));
      continue;
    }
    if (tracked.has(declaration)) continue;
    const spawner = { name: declaration.name.text, index, file: spawn.module.absolute };
    tracked.set(declaration, spawner);
    if (!spawnersByFile.has(spawner.file)) spawnersByFile.set(spawner.file, []);
    spawnersByFile.get(spawner.file).push(spawner);
  }
  if (spawnersByFile.size > 0) {
    const other = (names) => `it uses the git spawner ${names.map((each) => `\`${each}\``).join(", ")} other than by a call the gate reads`;
    const reexports = (names) => `it re-exports the git spawner ${names.map((each) => `\`${each}\``).join(", ")}, whose calls the gate does not read`;
    for (const file of scanned.flatMap((each) => each.files)) {
      if (runnerSet.has(file)) continue;
      const module = read(file);
      const local = new Map(tracked);
      const namespaces = new Map();
      for (const statement of module.tree.statements) {
        const specifier = (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined ? stringValue(statement.moduleSpecifier) : null;
        const target = specifier === null ? null : resolveSpecifier(repositoryRoot, file, specifier);
        const spawners = target === null || target === undefined ? null : spawnersByFile.get(target) ?? null;
        if (spawners === null) continue;
        if (ts.isImportDeclaration(statement)) {
          const clause = statement.importClause;
          if (clause === undefined || clause.isTypeOnly) continue;
          const bindings = clause.namedBindings;
          if (bindings !== undefined && ts.isNamespaceImport(bindings)) namespaces.set(bindings, spawners);
          if (bindings !== undefined && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              const spawner = spawners.find((each) => each.name === (element.propertyName ?? element.name).text);
              if (!element.isTypeOnly && spawner !== undefined) local.set(element, spawner);
            }
          }
        } else if (!statement.isTypeOnly) {
          const clause = statement.exportClause;
          const names = clause === undefined || !ts.isNamedExports(clause)
            ? spawners.map((each) => each.name)
            : clause.elements.filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text).filter((each) => spawners.some((spawner) => spawner.name === each));
          if (names.length > 0) add("git-args", module, "<module>", statement, reexports(names), gitKey(statement, [reexports(names)]));
        }
      }
      const checkCall = (call, spawner) => {
        const spreadAt = call.arguments.findIndex((argument) => ts.isSpreadElement(argument));
        const reasons = spreadAt !== -1 && spreadAt <= spawner.index
          ? ["its arguments are passed in a spread the gate does not read"]
          : gitArgumentReasons(call.arguments[spawner.index] ?? null, null).reasons;
        if (reasons.length > 0) add("git-args", module, enclosingFunction(call).name, call, reasons.join("; "), gitKey(call, reasons));
      };
      const visit = (node) => {
        if (ts.isIdentifier(node) && !isInTypePosition(node)) {
          const parent = node.parent;
          const naming = (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.name === node;
          const member = (ts.isPropertyAccessExpression(parent) && parent.name === node) || ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent)) && parent.name === node);
          const importing = ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
          const declarations = naming || member || importing ? [] : nearestDeclarations(node, node.text);
          const spawner = declarations.length === 1 ? local.get(declarations[0]) : undefined;
          const namespace = declarations.length === 1 ? namespaces.get(declarations[0]) : undefined;
          if (spawner !== undefined && ts.isExportSpecifier(parent)) {
            const renamed = parent.propertyName !== undefined && parent.propertyName.text !== parent.name.text;
            const own = module.absolute === spawner.file;
            if (!own || renamed) {
              const why = own ? `it re-exports the git spawner \`${spawner.name}\` under another name, whose calls the gate does not read` : reexports([spawner.name]);
              add("git-args", module, "<module>", parent, why, gitKey(parent, [why]));
            }
          } else if (spawner !== undefined) {
            if (isClimbedCallee(node)) checkCall(climb(node).holder, spawner);
            else add("git-args", module, enclosingFunction(node).name, node, other([spawner.name]), gitKey(node, [other([spawner.name])]));
          } else if (namespace !== undefined) {
            const held = ts.isPropertyAccessExpression(parent) && parent.expression === node ? namespace.find((each) => each.name === parent.name.text) : null;
            if (held === null) add("git-args", module, enclosingFunction(node).name, node, other(namespace.map((each) => each.name)), gitKey(node, [other(namespace.map((each) => each.name))]));
            else if (held !== undefined && isClimbedCallee(parent)) checkCall(climb(parent).holder, held);
            else if (held !== undefined) add("git-args", module, enclosingFunction(parent).name, parent, other([held.name]), gitKey(parent, [other([held.name])]));
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(module.tree);
    }
  }

  return { findings, problems, gitSpawners, runnerSet: [...runnerSet].map(name).sort(), reach: daemons.parent.size, read, sourceRoot };
}

function readEntriesExtra(repositoryRoot, path) {
  const absolute = resolve(repositoryRoot, path);
  if (!existsSync(absolute)) return { gitSpawners: null, raw: null };
  try {
    const raw = JSON.parse(readFileSync(absolute, "utf8"));
    return { gitSpawners: Array.isArray(raw.gitSpawners) ? raw.gitSpawners : null, raw };
  } catch {
    return { gitSpawners: null, raw: null };
  }
}

export function checkActionsBoundary(options = {}) {
  const repositoryRoot = canonicalRoot(options.repositoryRoot ?? REPO_ROOT);
  const started = performance.now();
  const result = actionsBoundaryFindings({ repositoryRoot });
  const acceptance = readAcceptance(repositoryRoot, ACCEPTANCE_PATH);
  const problems = [...acceptance.problems, ...result.problems];
  const entries = acceptance.entries.filter((entry) => entry.check === CHECK_ID);
  for (const entry of entries) {
    if (typeof entry.owns !== "string" || entry.owns.length === 0) problems.push(`${ACCEPTANCE_PATH}: ${entry.key} says nothing about what it owns`);
    if (!Number.isInteger(entry.count) || entry.count < 1) problems.push(`${ACCEPTANCE_PATH}: ${entry.key} has no count`);
  }

  // One finding a key for the reconciliation; the count is checked here.
  const byKey = new Map();
  for (const finding of result.findings) {
    if (!byKey.has(finding.key)) byKey.set(finding.key, []);
    byKey.get(finding.key).push(finding);
  }
  const unique = [...byKey.values()].map((sites) => ({
    key: sites[0].key,
    detail: sites.map((site) => site.detail).join("\n      "),
  }));
  const reconciliation = reconcile(unique, entries, CHECK_ID);
  for (const accepted of reconciliation.accepted) {
    const sites = byKey.get(accepted.key).length;
    if (Number.isInteger(accepted.acceptance.count) && accepted.acceptance.count >= 1 && sites !== accepted.acceptance.count) {
      problems.push(`${accepted.key} matches ${sites} site(s), and its entry declares ${accepted.acceptance.count}`);
    }
    if (accepted.key.startsWith("signal::")) {
      for (const problem of signalCallerProblems(byKey.get(accepted.key), accepted.acceptance.callers)) problems.push(`${accepted.key}: ${problem}`);
    } else if (accepted.key.startsWith("git-args::") && accepted.acceptance.callers !== undefined) {
      for (const problem of signalCallerProblems(byKey.get(accepted.key), accepted.acceptance.callers, "git call")) problems.push(`${accepted.key}: ${problem}`);
    } else if (accepted.acceptance.callers !== undefined) {
      problems.push(`${accepted.key}: its entry lists callers, which the gate checks only on a signal entry and a git-args entry`);
    }
    const script = accepted.acceptance.script;
    const spawnSites = byKey.get(accepted.key).filter((site) => site.commands !== null && site.commands !== undefined);
    if (script === undefined) {
      // A command whose script the gate reads runs only under an entry that names it.
      const runners = [...new Set(spawnSites.flatMap((site) => site.commands.values))].filter((value) => SCANNED_RUNNERS.has(toolName(value)));
      for (const runner of runners) problems.push(`${accepted.key}: it runs \`${runner}\`, and its entry names no script to scan`);
      continue;
    }
    const absolute = resolve(repositoryRoot, SOURCE_ROOT, script.file ?? "");
    if (typeof script.file !== "string" || typeof script.symbol !== "string" || !existsSync(absolute)) {
      problems.push(`${accepted.key}: its script names no readable symbol`);
      continue;
    }
    for (const site of spawnSites) for (const problem of scriptArgumentProblems(site, script, absolute)) problems.push(`${accepted.key}: ${problem}`);
    const read = scriptText(result.read, absolute, script.symbol);
    for (const problem of read.problems) problems.push(`${accepted.key}: ${problem}`);
    for (const finding of scriptFindings(read.text, script)) problems.push(`${accepted.key}: the script it runs ${finding}`);
  }

  // Git spawners: exactly the declared set.
  const extra = readEntriesExtra(repositoryRoot, ACCEPTANCE_PATH);
  const declaredSpawners = extra.gitSpawners ?? [];
  if (extra.gitSpawners === null) problems.push(`${ACCEPTANCE_PATH} has no gitSpawners list`);
  const declared = new Set(declaredSpawners.map((spawner) => `${spawner.file}::${spawner.function}`));
  for (const [key, spawner] of result.gitSpawners) {
    if (!declared.has(key)) {
      problems.push(`${spawner.file}:${lineOf(spawner.module, spawner.node)} (${spawner.function}) spawns git and is not a declared git spawner`);
    }
  }
  for (const spawner of declaredSpawners) {
    if (!result.gitSpawners.has(`${spawner.file}::${spawner.function}`)) {
      problems.push(`declared git spawner ${spawner.file} ${spawner.function} spawns no git, remove it`);
    }
  }

  return {
    problems,
    reconciliation,
    runnerSet: result.runnerSet,
    reach: result.reach,
    sites: result.findings.length,
    entries: entries.length,
    gitSpawners: declaredSpawners.length,
    elapsedMs: performance.now() - started,
  };
}

export function formatActionsBoundary(result, strict = false) {
  const lines = [];
  lines.push(`Actions boundary check (ADR 011 decision 11). Allowances: ${ACCEPTANCE_PATH}.`);
  lines.push(
    `The daemons reach ${result.reach} modules. The runner's modules (exempt from rules B and C): ${
      result.runnerSet.length === 0 ? "none in this tree" : result.runnerSet.join(", ")
    }. ${result.sites} site(s) need an allowance; ${result.entries} entries and ${result.gitSpawners} git spawners are declared. ${Math.round(result.elapsedMs)} ms.`,
  );
  lines.push("");
  if (result.problems.length > 0) {
    lines.push(`Problems (${result.problems.length}):`);
    for (const problem of result.problems) lines.push(`  - ${problem}`);
    lines.push("");
  }
  lines.push(...formatAcceptanceSection(result.reconciliation, strict));
  return lines.join("\n");
}

function isMain() {
  return process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
}

if (isMain()) {
  const strict = process.argv.includes("--strict");
  const result = checkActionsBoundary();
  process.stdout.write(`${formatActionsBoundary(result, strict)}\n`);
  process.exitCode = exitCodeFor({ problems: result.problems, reconciliation: result.reconciliation, strict });
}

export const GATE_SOURCE = fileURLToPath(import.meta.url);
