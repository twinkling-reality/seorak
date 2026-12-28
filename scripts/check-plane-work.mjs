#!/usr/bin/env node

/**
 * check-plane-work.mjs: does the local plane still do its heavy work off the
 * thread that answers requests, does its recurring work still bound itself, and is
 * every child process that thread waits for declared?
 *
 * WHY THIS IS A GATE AND NOT FIVE PATCHES. The collector's data plane had five
 * separate responsiveness defects and they were one defect wearing five faces:
 * `node:sqlite` has no async API, so any statement blocks the thread it runs on
 * for its whole duration, and the daemon serves the dashboard from the same
 * process that captures. Three seams were built to answer that (a projection
 * worker thread, a memo keyed on the event high-water mark, and budgets that
 * refuse rather than truncate), and seams do not hold on their own. Patching the
 * routes one at a time leaves the sixth to be written next month, against a
 * reviewer who has to remember that the rule exists. This is what remembers.
 *
 * WHAT WAS MEASURED, on the author's 345,764-row history on 2026-09-09:
 *
 *   - `buildLocalOverviewProjectionOn` folds in 2,312 ms at 90 days and
 *     2,568 ms at 30. `queryLocalPrivatePeriod` held that fold inside
 *     `BEGIN IMMEDIATE`, so an API read held SQLite's write lock for two and a
 *     half seconds and the collector's own capture appends queued behind it. A
 *     concurrent writer's worst single-append wait was 3,456 ms against the
 *     5,000 ms `busy_timeout` in `openLocalHistory`; after the transaction was
 *     split it was 653 ms.
 *   - `buildLocalDeveloperModel` took 2,200 ms inline at 90 days before it moved
 *     off-thread.
 *   - The live board's per-session fan-out cost 12.3 ms over 1,003 sessions
 *     while a third of its statements re-read `local_session` rows the caller
 *     was already holding. Two statements per session cost 8.0 ms.
 *
 * ---------------------------------------------------------------------------
 * THE FOUR RULES
 * ---------------------------------------------------------------------------
 *
 * RULE 1, INLINE WINDOW FOLDS. A plane route may not fold a WINDOW inline.
 * Anything reachable from a declared entry point that calls a `buildLocal*`
 * function taking a `rangeDays` must go through `serveProjection`, which is the
 * one place the memo, the worker thread, and the inline fallback are wired
 * together. The readings under `local-readings/` are held to the same rule, since
 * the scoreboard folded its window there, under no builder's name, and held the
 * request thread for 5 s at 90 days of a synthetic 576,314-event history.
 *
 * THE HANDOFF ASKED FOR THIS RULE OVER EVERY BUILDER, AND THAT VERSION MEANS
 * NOTHING. Run it: it reports eight findings on a tree whose two known-bad
 * folds are already wrapped, because it cannot tell a window fold from a
 * per-session read. They are different cost classes and the numbers are not
 * close. Measured on the author's history on 2026-09-09: a 90-day window fold
 * is 2,312 ms and a 30-day one 2,568 ms, while the largest single session in
 * 5,605 answers a replay in 97 ms and an outcome in 29 ms, and the live board at
 * its real 30-minute horizon is four sessions and 0.6 ms. Eight findings needing
 * eight acceptance entries is a rule that has been talked out of firing, and the
 * next reader learns to add a ninth. Scoped to window folds it reported exactly
 * one, the private period read, and that was the one still true until its fold
 * moved to the projection thread too.
 *
 * A per-session read is not thereby unbounded. It is rule 2's, because what
 * grows there is the rows one session holds, and a row budget is the control
 * that fits that. A window fold grows with the whole history and no budget
 * helps, which is why it needs a different thread rather than a smaller number.
 *
 * RULE 2, UNDECLARED BUDGETS. A builder that ACCEPTS a `rowBudget` must be
 * passed one from the route, or be accepted here by name. `rowBudget` defaults
 * to null, which means unbounded, so a call site that simply omits it is
 * indistinguishable from one that thought about it and chose not to bound. That
 * is the shape `/replay/:id` had: it passed no budget at all and both bindings
 * read every row of a session with no window, while the outcome route three
 * lines above it refused exactly that shape on a routable socket. `rowBudget:
 * null` stops being a shrug and becomes an entry in the acceptance file.
 *
 * RULE 3, UNGUARDED TICKS. Every `managedInterval` tick in the daemon carries a
 * re-entrancy guard, and it must RELEASE it: a flag that is tested and taken but
 * never set back to false is a run-once latch, which stops the work altogether
 * and is strictly worse than the overlap it was added to prevent.
 *
 * A tick whose work can outlast its own interval and that does not refuse to
 * overlap itself runs two copies of that work. In `syncCaptureSettings`'s case
 * the cost is not a torn file (its `writeFileSync` and `renameSync` are adjacent
 * synchronous calls and cannot interleave) but response REORDERING: two syncs in
 * flight, the older lands second, and the capture toggles left on disk are the
 * stale ones.
 *
 * RULE 3 DOES NOT REQUIRE A TIME BUDGET, AND THE HANDOFF THAT ASKED FOR THIS
 * GATE SAID IT SHOULD. It asked for "re-entrancy guarded AND time budgeted",
 * and that rule is red on a correct tree: three of the eight ticks are guarded
 * and carry no time budget, and they do not need one. A tick that spawns a git
 * subprocess per repository needs a deadline it checks at the cheap/expensive
 * boundary, which is what `survivalBlameBudgetMs()` gives the momentum sweep. A
 * tick that awaits one HTTP request already has its bound in the AbortSignal it
 * is handed. A gate that fails correct code gets weakened rather than obeyed,
 * which is the exact failure `check-gate-coverage.mjs` was written after. So the
 * guard is mechanical and required, and the time budget is DECLARED per tick in
 * the acceptance file's `ticks` table: the gate refuses a tick nobody has
 * classified, which is the part that does not rot.
 *
 * RULE 4, UNDECLARED SYNCHRONOUS SPAWNS. `spawnSync`, `execFileSync` and `execSync`
 * hold their thread until the child is gone, and the daemon has one thread for its
 * capture, its ticks and every answer. So each function that uses one of the three, in
 * any module that `daemon.ts` loads, is declared in the acceptance file's `syncSpawns`
 * table: which tools it runs, what bounds them, and why it may wait for them there. A
 * use nobody declared fails, and so does a declaration whose use is gone, so the table
 * loses a line with every function that gives up its synchronous child, as one does that
 * moves to `runCapture`, which is awaited. A function that can do both keeps its line:
 * `git` and `runLocalGit` are awaited when they are given a stop signal, and the rule does
 * not see which callers give them one.
 *
 * A use is more than a call. An alias is one, and so is a property, a re-export or a
 * default parameter. When the rule was written `local-notify.ts` still took its spawn as
 * `spawn = spawnSync` and called it by that name, so a rule about calls would not have
 * seen a banner.
 *
 * IT WALKS IMPORTS AND NOT CALLS, which is why every line of the table has a reason in
 * it. On 2026-12-24 it finds eight functions in six of 341 modules. The daemon calls
 * one of them, which asks `ps` who has the pid of a process that is gone. Two that run git,
 * `git` and `runLocalGit`, it only awaits. The other five run only in a hook or a command, in
 * a process of its own. Three requests can hold the thread for a child:
 * PUT /settings, PUT /chat/config and POST /v1/ingest for one `ps` of 500 ms at most, when a
 * killed process left `settings.lock` or `events.lock` behind. Others wait for a tool too, like
 * GET /capacity for `ps`, `sysctl` or `vm_stat` and POST /accounts/refresh for the Keychain, but
 * those are awaited. What came out while the reasons were written was a tick: the Antigravity
 * tailer ran 1,246 git commands in one turn of the loop, 6.7 s and more, for a conversation of
 * 249 edits whose folder is not on record.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT CANNOT SEE, SAID OUT LOUD
 * ---------------------------------------------------------------------------
 *
 * The call walk follows a NAME: a bare identifier, called or handed on, or a member of a
 * namespace import. So it reaches the chat's intents, which sit in an array that a
 * loop calls through a variable. It does not follow a method call, a class, an object
 * built at run time, or a dynamic import. That is not a shortcut, it is the boundary
 * of what a parser without a type checker can honestly claim, and the plane has one
 * instance of it that matters: `handleRequest` reaches the mounted MCP surface through
 * `integrations.serveMcp(...)`, a method on a class. So the MCP query handlers are a
 * DECLARED entry point rather than a discovered one, and `REACH_FLOOR` below fails if
 * the walk stops reaching a module it is supposed to reach. Without that floor, a
 * refactor that made the walk blind would report clean, which is worse than reporting
 * nothing. `SPAWN_REACH_FLOOR` does the same for the import walk of rule 4.
 *
 * RULE 4 SEES WHERE A SPAWN IS HANDED ON, NOT WHERE IT IS CALLED IN THE END. Putting one
 * of the three into a parameter, an object, a class, a variable that is assigned later or
 * a choice like `given ?? spawnSync` is a use, and so is binding or returning it. A call
 * through what comes out of that is not. So one that comes in as a parameter from outside
 * the walk is not seen at all, and neither is what a package or a native addon does. What
 * `require`, `createRequire` or `process.getBuiltinModule` loads is seen only when a
 * literal names child_process there, and not when the loader is called as a member under a
 * name of its own, such as `this.#load`. In every module that this walk reaches, rule A of
 * check-actions-boundary.mjs fails on any of those loaders that nobody declared.
 *
 * An import that names no .ts file the walk can find is not passed over, it is a problem
 * of its own. Only a package, a builtin and a JSON file are let through. Two functions of
 * one name in one file that both use one of the three are a problem as well, because one
 * key cannot declare both. And because the rule does not know who calls what, a declared
 * function that the daemon starts to call stays green: that is what its `falsifiedWhen` is
 * for. Nor does it compare a declaration with the code: a second tool in a declared function,
 * or a timeout that goes away, stays green as well.
 *
 * A SPAWN IS NOT THE ONLY THING THAT HOLDS A THREAD, and its timeout is not the whole of
 * its wait. `Atomics.wait`, a synchronous file read and a statement that waits for SQLite's
 * lock hold it too, and no rule here looks for them. A timeout only asks the child to stop:
 * on 2026-12-24 one that did not listen held a `spawnSync` with a timeout of 500 ms for the
 * 5 s that it ran.
 *
 * THE BUILDER SET IS DERIVED, NEVER LISTED. It is every exported function in
 * `local-projection.ts` whose name begins with `buildLocal`. A hand-written list
 * of the builders that exist today would be green forever and would not see the
 * next one.
 *
 * THE READINGS ARE DERIVED FROM THEIR SQL. A function exported under
 * `local-readings/` or `local-projection/` folds a window when it reaches, through any
 * number of names, a SELECT from `local_event` with neither a LIMIT nor one session,
 * `session_id = ?`, to hold it. One that has either is a bounded read, or grows with
 * one session. A list of sessions is not credited, because nothing says how long it
 * is. The statement is judged as one literal, so SQL glued together from pieces is out
 * of this gate's sight, and so is a fold written straight into a query module.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

import {
  exitCodeFor,
  formatAcceptanceSection,
  readAcceptance,
  reconcile,
  REPO_ROOT,
} from "./open-core-ownership.mjs";

export const CHECK_ID = "plane-work";
export const ACCEPTANCE_PATH = "docs/reference/plane-work-acceptance.json";
export const SOURCE_ROOT = "packages/collector/src";
export const BUILDER_MODULE = "local-projection.ts";
/** Where folds live that the builder module does not hand out: the readings several
 *  surfaces share, and the folds behind the builders, when a route imports one itself. */
export const READINGS_FOLDERS = Object.freeze(["local-readings", "local-projection"]);
export const DAEMON_MODULE = "daemon.ts";
export const WRAPPER = "serveProjection";
/** The wrapper's argument that runs only when the worker could not. */
const INLINE_ARGUMENT = 4;
export const INTERVAL_FACTORY = "managedInterval";
/** Only a name starting this way is a projection builder, and every exported
 *  function in the builder module that starts this way is one. */
const BUILDER_PREFIX = "buildLocal";

/**
 * Where a request enters. Declared rather than discovered, because the
 * walk cannot follow the form that one of them is reached in, and nothing calls
 * the server callback by name.
 */
export const ENTRY_POINTS = Object.freeze([
  Object.freeze({
    module: "local-plane.ts",
    function: "handleRequest",
    why: "The plane's own request handler, whose route switch answers every first-party surface on both the loopback and the self-hosted binding.",
  }),
  Object.freeze({
    module: "local-private-http.ts",
    function: "handleLocalPrivateApi",
    why: "The versioned private integration API. Reached from handleRequest by name, so the walk would find it anyway; declared so that a change in the call form cannot silently drop the whole API family from rule 1.",
  }),
  Object.freeze({
    module: "local-private-mcp.ts",
    function: "createLocalPrivateMcpQueryHandlers",
    why: "The mounted stateless MCP resource's query handlers. NOT reachable by the walk: handleRequest reaches MCP through integrations.serveMcp(...), a method call on a class, and the walk follows names only.",
  }),
]);

/**
 * Modules the walk must still reach. A floor, not a list to grow: reaching zero
 * of these means the walk went blind, and a blind walk reports clean.
 */
export const REACH_FLOOR = Object.freeze([
  Object.freeze({
    module: "local-plane.ts",
    minBuilderCalls: 5,
    why: "Holds the route switch and the two window loaders, which reach serveProjection in local-plane/projection-serve.ts and are what rule 1 reads.",
  }),
  Object.freeze({
    module: "local-private-queries.ts",
    minBuilderCalls: 3,
    why: "Holds queryLocalPrivatePeriod, which is where the worst fold in the plane's history lived until it went through serveProjection. A gate that reads only local-plane.ts route bodies reports clean on it, which is why the reach crosses modules at all.",
  }),
  Object.freeze({
    module: "local-private-queries/scoreboard.ts",
    minBuilderCalls: 1,
    why: "Holds the private scoreboard, which local-private-queries.ts only hands on, so reaching it proves that the walk goes through a facade.",
  }),
  Object.freeze({
    module: "local-plane/chat.ts",
    minBuilderCalls: 4,
    why: "Holds the readings that the loopback chat's intents ask for.",
  }),
]);

/**
 * Modules that `daemon.ts` must still reach through its imports, for rule 4. What the
 * walk does not reach has no spawn to declare, so without these a walk that went blind
 * would ask for the declarations to be removed instead of saying what happened to it.
 */
export const SPAWN_REACH_FLOOR = Object.freeze([
  Object.freeze({
    module: "git/runner.ts",
    why: "Runs git for the collector. Only the re-exports of git.ts lead to it, so reaching it proves that the walk goes through a facade.",
  }),
  Object.freeze({
    module: "local-readings/cli-verify.ts",
    why: "Holds the verify reading. Only local-plane.ts and the modules behind it lead there, so reaching it proves that the walk covers the side that answers requests.",
  }),
  Object.freeze({
    module: "machine-observer.ts",
    why: "Reads the process table for the machine tick. Only machine-daemon.ts leads to it, so reaching it proves that the walk covers the daemon's own work as well.",
  }),
]);

export class PlaneWorkCheckError extends Error {
  constructor(message) {
    super(message);
    this.name = "PlaneWorkCheckError";
  }
}

/* -------------------------------------------------------------------------- */
/* Parsing                                                                     */
/* -------------------------------------------------------------------------- */

const parsed = new Map();

/**
 * A module's tree. The suite runs the whole gate once per violation it plants, and every
 * module but the planted one is the same each time, so a text is parsed once.
 */
function parseModule(source, path) {
  if (parsed.get(path)?.text !== source) {
    // setParentNodes must be true: `wrappedBy` walks upward from a call site.
    parsed.set(
      path,
      ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS),
    );
  }
  return parsed.get(path);
}

/**
 * Where a name that a module exports is declared, through any number of facades,
 * whether they say `export { name } from`, `export * from`, or import a name and
 * export it. A facade declares nothing itself, so a walk that stopped there would
 * never see the queries that `local-private-queries.ts` hands on. The builder module
 * is the end of the line for what it declares, and a facade for what it only hands on.
 */
function declaredAt(load, sourceRoot, module, name, seen = new Set()) {
  const here = { module, name };
  if (seen.has(`${module}::${name}`)) return here;
  seen.add(`${module}::${name}`);
  const index = load(module);
  if (index === null) return here;
  const local = index.localExports.get(name) ?? name;
  if (index.declarations.has(local) || index.constants.has(local)) return { module, name: local };
  const from = index.reExports.get(name) ?? index.imports.get(local);
  const next = (specifier, importedName) => {
    const target = resolveRelativeModule(index.file, specifier);
    return target === null
      ? null
      : declaredAt(load, sourceRoot, relative(sourceRoot, target), importedName, seen);
  };
  if (from !== undefined) return next(from.specifier, from.importedName) ?? here;
  for (const specifier of index.starExports) {
    const found = next(specifier, name);
    if (found === null) continue;
    const there = load(found.module);
    if (found.module === BUILDER_MODULE) {
      if (there.exportedFunctions.has(found.name)) return found;
    } else if (there?.declarations.has(found.name) || there?.constants.has(found.name)) {
      return found;
    }
  }
  return here;
}

/** The same relative-specifier resolution `check-projection-closure.mjs` uses,
 *  so both gates agree on what an import points at. */
function resolveRelativeModule(fromFile, specifier) {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [
    base.replace(/\.js$/, ".ts"),
    `${base}.ts`,
    `${base}/index.ts`,
    base,
  ]) {
    if (candidate.endsWith(".ts") && existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * A module's walkable declarations and its relative-import bindings.
 *
 * A declaration is walkable when it has a body this gate can descend into: a
 * function declaration, or a `const` bound to an arrow or function expression.
 */
function moduleIndex(file, source) {
  const tree = parseModule(source, file);
  const declarations = new Map();
  const imports = new Map();
  const exportedFunctions = new Map();
  const constants = new Map();
  const namedTypes = new Map();
  const namespaces = new Map();
  const reExports = new Map();
  const starExports = [];
  // The name a module exports to the name it has inside it, where the two are
  // written apart: `export { f }`, `export { f as g }`, `export default f`.
  const localExports = new Map();
  for (const statement of tree.statements) {
    if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) {
      namedTypes.set(statement.name.text, statement);
    }
    if (ts.isImportDeclaration(statement)) {
      const specifier = statement.moduleSpecifier;
      if (!ts.isStringLiteral(specifier)) continue;
      const clause = statement.importClause;
      if (clause === undefined) continue;
      const bindings = clause.namedBindings;
      if (clause.name !== undefined) {
        imports.set(clause.name.text, { specifier: specifier.text, importedName: "default" });
      }
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        // `import * as projection from "./local-projection.ts"` then
        // `projection.buildLocalOverview(...)`. Recorded so the member-call
        // branch of the walk can recognise it instead of counting it as one more
        // unfollowable method call.
        namespaces.set(bindings.name.text, specifier.text);
      }
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          imports.set(element.name.text, {
            specifier: specifier.text,
            importedName: (element.propertyName ?? element.name).text,
          });
        }
      }
      continue;
    }
    if (ts.isExportDeclaration(statement)) {
      const from = statement.moduleSpecifier?.text;
      if (statement.exportClause === undefined) {
        starExports.push(from);
      } else if (ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) {
          const inner = (element.propertyName ?? element.name).text;
          if (from === undefined) localExports.set(element.name.text, inner);
          else reExports.set(element.name.text, { specifier: from, importedName: inner });
        }
      }
      continue;
    }
    if (ts.isExportAssignment(statement)) {
      if (ts.isIdentifier(statement.expression)) {
        localExports.set("default", statement.expression.text);
      } else {
        declarations.set("default", statement.expression);
        exportedFunctions.set("default", statement.expression);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(statement)) {
      const name = statement.name?.text ?? "default";
      declarations.set(name, statement);
      if (isExported(statement)) exportedFunctions.set(name, statement);
      if (statement.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) {
        localExports.set("default", name);
      }
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const initializer = declaration.initializer;
        if (initializer === undefined || !ts.isIdentifier(declaration.name)) continue;
        if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) {
          declarations.set(declaration.name.text, initializer);
          if (isExported(statement)) {
            exportedFunctions.set(declaration.name.text, initializer);
          }
        } else {
          constants.set(declaration.name.text, initializer);
        }
      }
    }
  }
  for (const name of localExports.values()) {
    if (declarations.has(name)) exportedFunctions.set(name, declarations.get(name));
  }
  return {
    file,
    tree,
    declarations,
    constants,
    imports,
    exportedFunctions,
    namedTypes,
    namespaces,
    reExports,
    starExports,
    localExports,
  };
}

function isExported(node) {
  return (
    node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true
  );
}

/** Hands out a module's index by its path under the source root, read and parsed once. */
function moduleLoader(sourceRoot, read) {
  const indexes = new Map();
  return (relativePath) => {
    const hit = indexes.get(relativePath);
    if (hit !== undefined) return hit;
    const absolute = resolve(sourceRoot, relativePath);
    const source = read(absolute);
    if (source === null) return null;
    const index = moduleIndex(absolute, source);
    indexes.set(relativePath, index);
    return index;
  };
}

/* -------------------------------------------------------------------------- */
/* The builder set, derived from the builder module's own exports              */
/* -------------------------------------------------------------------------- */

/**
 * Every `buildLocal*` the builder module exports, classified by the two
 * parameters that decide which rule it answers to.
 *
 * `windowed` means it takes a `rangeDays`, so its cost grows with the whole
 * history and rule 1 applies. `budgeted` means it takes a `rowBudget`, so its
 * cost grows with one session and rule 2 applies. A builder can be neither, and
 * then this gate has nothing to say about it, which is the honest answer rather
 * than a finding nobody can act on.
 */
export function builderSet(source, file = BUILDER_MODULE) {
  const index = moduleIndex(file, source);
  const builders = new Map();
  for (const [name, node] of index.exportedFunctions) {
    if (!name.startsWith(BUILDER_PREFIX)) continue;
    builders.set(name, {
      budgeted: acceptsProperty(node, "rowBudget", index.namedTypes),
      windowed: acceptsProperty(node, "rangeDays", index.namedTypes),
    });
  }
  return builders;
}

/**
 * True when any parameter's type carries a property of this name.
 *
 * It has to FOLLOW NAMED TYPES, not just descend the type node, and the two
 * properties this gate asks about are why: `rowBudget` is written inline as an
 * intersection (`LocalReadOptions & { rowBudget?: number | null }`) while
 * `rangeDays` is a member of the named `LocalOverviewOptions`, which itself
 * `extends LocalReadOptions`. A version of this that only descended the type
 * node found every `rowBudget` and no `rangeDays`, so rule 1 reported clean on
 * the one fold in the tree that was inline then. That is the failure mode a
 * static gate has to be tested against rather than reasoned about.
 *
 * Resolution is confined to types declared in the SAME module, which is where
 * all of them are, and `seen` makes a self-referential type terminate.
 */
function acceptsProperty(node, property, namedTypes = new Map()) {
  const seen = new Set();
  let found = false;
  const visit = (child) => {
    if (found || child === undefined) return;
    if (
      ts.isPropertySignature(child) &&
      ts.isIdentifier(child.name) &&
      child.name.text === property
    ) {
      found = true;
      return;
    }
    if (ts.isTypeReferenceNode(child) && ts.isIdentifier(child.typeName)) {
      const name = child.typeName.text;
      if (!seen.has(name)) {
        seen.add(name);
        const declaration = namedTypes.get(name);
        if (declaration !== undefined) {
          if (ts.isInterfaceDeclaration(declaration)) {
            for (const member of declaration.members) visit(member);
            for (const clause of declaration.heritageClauses ?? []) {
              for (const type of clause.types) visit(type.expression);
              for (const type of clause.types) visit(type);
            }
          } else {
            visit(declaration.type);
          }
        }
      }
    }
    // An `extends` clause's expression is an Identifier, not a TypeReference,
    // so it is resolved by name here too.
    if (ts.isIdentifier(child) && namedTypes.has(child.text) && !seen.has(child.text)) {
      seen.add(child.text);
      const declaration = namedTypes.get(child.text);
      if (ts.isInterfaceDeclaration(declaration)) {
        for (const member of declaration.members) visit(member);
        for (const clause of declaration.heritageClauses ?? []) {
          for (const type of clause.types) visit(type.expression);
        }
      } else {
        visit(declaration.type);
      }
    }
    ts.forEachChild(child, visit);
  };
  for (const parameter of node.parameters) visit(parameter.type);
  return found;
}

/* -------------------------------------------------------------------------- */
/* The window readings, derived from the SQL they reach                        */
/* -------------------------------------------------------------------------- */

/** Where a statement reads the events: after FROM, JOIN or a comma, with or without a
 *  schema and quotes. */
const EVENT_SOURCE = /(?:\bFROM|\bJOIN|,)\s*(?:\w+\s*\.\s*)?["`[]?local_event\b/i;

/**
 * True when a SELECT reads events with nothing that keeps its row count from growing
 * with the history. Each SELECT answers for itself: a LIMIT on another one, inside
 * it or around it, does not bound what this one reads. Only `session_id = ?` holds
 * it to a session. A list or a join of session ids can name every session there is.
 */
function readsUnboundedEvents(sql) {
  let rest = sql.replace(/--[^\n]*|\/\*[^]*?\*\//g, " ");
  if (!/\bSELECT\b/i.test(rest)) return false;
  const unbounded = (select) =>
    EVENT_SOURCE.test(select) &&
    !/\bLIMIT\b/i.test(select) &&
    !/\bsession_id\s*=\s*\?/i.test(select);
  // Innermost parentheses first. One that holds a SELECT is judged and taken out, any
  // other one is part of the SELECT around it.
  for (let inner; (inner = /\(([^()]*)\)/.exec(rest)) !== null; ) {
    const nested = /\bSELECT\b/i.test(inner[1]);
    if (nested && unbounded(inner[1])) return true;
    rest = rest.replace(inner[0], () => (nested ? " " : ` ${inner[1]} `));
  }
  return unbounded(rest);
}

/** The text of a string or template literal, with a gap for each substitution. */
function literalText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (!ts.isTemplateExpression(node)) return null;
  return [node.head, ...node.templateSpans.map((span) => span.literal)]
    .map((part) => part.text)
    .join(" ");
}

/** Every exported reading that folds a window, as `module::name`. */
function windowReadings(sourceRoot, load) {
  const follow = (module, name, seen) => {
    if (module === BUILDER_MODULE) return false;
    const declared = declaredAt(load, sourceRoot, module, name);
    return reaches(declared.module, declared.name, seen);
  };
  const reaches = (module, name, seen) => {
    const identity = `${module}::${name}`;
    if (seen.has(identity) || module === BUILDER_MODULE) return false;
    seen.add(identity);
    const index = load(module);
    if (index === null) return false;
    const node = index.declarations.get(name) ?? index.constants.get(name);
    if (node === undefined) return false;
    let found = false;
    const visit = (child) => {
      if (found) return;
      const text = literalText(child);
      if (text !== null && readsUnboundedEvents(text)) found = true;
      // Any mention counts, not a call alone: a statement can be a named constant and
      // a function can be handed on as a callback.
      if (ts.isIdentifier(child)) {
        const imported = index.imports.get(child.text);
        const target = imported && resolveRelativeModule(index.file, imported.specifier);
        found ||= imported
          ? Boolean(target) && follow(relative(sourceRoot, target), imported.importedName, seen)
          : reaches(module, child.text, seen);
      }
      ts.forEachChild(child, visit);
    };
    visit(node);
    return found;
  };

  const readings = new Set();
  for (const folder of READINGS_FOLDERS) {
    for (const file of readdirSync(resolve(sourceRoot, folder), { recursive: true })) {
      if (!file.endsWith(".ts")) continue;
      const module = join(folder, file);
      for (const name of load(module).exportedFunctions.keys()) {
        if (reaches(module, name, new Set())) readings.add(`${module}::${name}`);
      }
    }
  }
  return readings;
}

/* -------------------------------------------------------------------------- */
/* The walk                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Every place inside a node that names something it could run: a bare identifier, or
 * a member of a namespace import. A name counts whether or not it is called there. A
 * chat intent sits in an array that a loop calls through a variable, and a reading
 * can be handed to `withReadSnapshot`. Arrow bodies, object literals and immediately
 * invoked functions are all descended: the plane's routes are written in them.
 * `memberCalls` counts the method calls, which name nothing that can be followed.
 */
function mentionsIn(node, namespaces) {
  const mentions = [];
  let memberCalls = 0;
  const visit = (child) => {
    if (ts.isTypeNode(child)) return;
    if (ts.isIdentifier(child)) mentions.push({ node: child, name: child.text });
    else if (ts.isPropertyAccessExpression(child)) {
      const namespace =
        ts.isIdentifier(child.expression) ? namespaces.get(child.expression.text) : undefined;
      if (namespace !== undefined) {
        mentions.push({ node: child, name: child.name.text, specifier: namespace });
      } else {
        if (callOf(child) !== null) memberCalls += 1;
        visit(child.expression);
      }
    } else if (ts.isPropertyAssignment(child)) visit(child.initializer);
    else ts.forEachChild(child, visit);
  };
  ts.forEachChild(node, visit);
  return { mentions, memberCalls };
}

/** The call a mention is the callee of, through parentheses and `!`, or null. */
function callOf(mention) {
  let node = mention;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent)) {
    node = node.parent;
  }
  return ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : null;
}

/**
 * The enclosing `serveProjection(...)` call this builder call is DEFERRED by, or
 * null.
 *
 * Being lexically inside the wrapper's argument list is not enough, and the
 * difference is the whole point of the wrapper. `serveProjection(kind,
 * directory, parameters, job, inline)` evaluates its arguments on the request
 * thread before it is entered, and `job` is a function it calls there as well, to
 * describe the work to the worker. Only `inline` waits for the worker to fail. A
 * fold written as `serveProjection("overview", dir, buildLocalOverview(...), job,
 * inline)` runs exactly where the rule forbids it while looking wrapped, so
 * the check is that the mention sits in the `inline` ARGUMENT, as that function or
 * inside its literal, not merely inside the wrapper's parentheses.
 */
function wrappedBy(call, name) {
  let child = call;
  let node = call.parent;
  while (node !== undefined) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === name
    ) {
      // `child` is the wrapper argument this call was reached through.
      const deferred =
        node.arguments[INLINE_ARGUMENT] === child &&
        // The function by its name. A call there has folded already.
        ((child === call && !ts.isCallExpression(call)) ||
          ts.isArrowFunction(child) ||
          ts.isFunctionExpression(child));
      return deferred ? node : null;
    }
    child = node;
    node = node.parent;
  }
  return null;
}

function lineOf(tree, node) {
  return tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
}

/**
 * Walk outward from the declared entry points, recording every call to a
 * projection builder.
 *
 * The walk NEVER enters the builder module. That one rule earns its place
 * twice: it keeps the walk out of the projection's own modules, and
 * it stops the false positive where one builder calls another (
 * `buildLocalSessionOutcome` calls `buildLocalSessionOutcomeOnDatabase`) and a
 * builder calling a builder reads as a route folding inline.
 */
export function walkPlaneReach({
  sourceRoot,
  read = defaultRead,
  load = moduleLoader(sourceRoot, read),
  entryPoints = ENTRY_POINTS,
}) {
  const builderModule = load(BUILDER_MODULE);
  if (builderModule === null) {
    return { problems: [`${BUILDER_MODULE} is missing from ${SOURCE_ROOT}`] };
  }
  const builders = builderSet(read(resolve(sourceRoot, BUILDER_MODULE)), BUILDER_MODULE);

  const readings = windowReadings(sourceRoot, load);

  const problems = [];
  for (const folder of READINGS_FOLDERS) {
    if ([...readings].some((reading) => reading.startsWith(`${folder}/`))) continue;
    problems.push(
      `no reading under ${folder}/ was found to fold a window, so rule 1 has stopped covering them`,
    );
  }
  const reached = new Set();
  const builderCalls = [];
  const readingCalls = [];
  let unfollowedMemberCalls = 0;

  const queue = [];
  for (const entry of entryPoints) {
    const index = load(entry.module);
    if (index === null) {
      problems.push(`entry point module ${entry.module} is missing`);
      continue;
    }
    if (!index.declarations.has(entry.function)) {
      problems.push(
        `entry point ${entry.module}:${entry.function} no longer exists; the walk starts nowhere`,
      );
      continue;
    }
    queue.push({ module: entry.module, name: entry.function });
  }

  // Where another module calls a window reading. A reading that calls a reading is
  // the same fold, and it is reported once, where the request path enters it.
  const noteReading = (declared, seen) => {
    if (!readings.has(`${declared.module}::${declared.name}`)) return;
    if (READINGS_FOLDERS.some((folder) => seen.module.startsWith(`${folder}/`))) return;
    readingCalls.push({ reading: declared.name, ...seen });
  };

  const visited = new Set();
  while (queue.length > 0) {
    const { module, name } = queue.pop();
    const identity = `${module}::${name}`;
    if (visited.has(identity)) continue;
    visited.add(identity);
    if (module === BUILDER_MODULE) continue;
    const index = load(module);
    if (index === null) continue;
    const declaration = index.declarations.get(name) ?? index.constants.get(name);
    if (declaration === undefined) continue;
    // Only once a declaration's mentions are actually about to be scanned.
    reached.add(module);
    const { mentions, memberCalls } = mentionsIn(declaration, index.namespaces);
    unfollowedMemberCalls += memberCalls;

    for (const mention of mentions) {
      const imported =
        mention.specifier === undefined
          ? index.imports.get(mention.name)
          : { specifier: mention.specifier, importedName: mention.name };
      if (imported === undefined) {
        if (index.declarations.has(mention.name) || index.constants.has(mention.name)) {
          queue.push({ module, name: mention.name });
        }
        continue;
      }
      const target = resolveRelativeModule(index.file, imported.specifier);
      if (target === null) continue;
      const declared = declaredAt(
        load,
        sourceRoot,
        relative(sourceRoot, target),
        imported.importedName,
      );
      const call = callOf(mention.node);
      const seen = {
        module,
        line: lineOf(index.tree, mention.node),
        wrapped: wrappedBy(call ?? mention.node, WRAPPER) !== null,
      };
      if (declared.module === BUILDER_MODULE) {
        const builder = builders.get(declared.name);
        if (builder !== undefined) {
          builderCalls.push({
            builder: declared.name,
            budgeted: builder.budgeted,
            windowed: builder.windowed,
            ...seen,
            rowBudget: call === null ? "unprovable" : rowBudgetArgument(call),
          });
        }
        continue;
      }
      noteReading(declared, seen);
      queue.push(declared);
    }
  }

  // THE FLOOR IS ON WHAT THE WALK SAW, NOT ON WHICH FILES IT OPENED, and the
  // first draft had it on the latter, which cannot detect the failure it exists
  // for: `reached` was filled from the entry-point list before a single call was
  // inspected, so a walk that went blind the instant it started still reported
  // both floor modules reached. Counting builder call sites is the difference
  // between "the file was opened" and "the rules were applied to it".
  for (const floor of REACH_FLOOR) {
    const seen = builderCalls.filter((call) => call.module === floor.module).length;
    if (seen < floor.minBuilderCalls) {
      problems.push(
        `the walk found ${seen} projection builder call sites in ${floor.module}, below the floor of ${floor.minBuilderCalls}, so rule 1 and rule 2 have stopped covering it: ${floor.why}`,
      );
    }
  }

  return {
    problems,
    builders,
    builderCalls,
    readings,
    readingCalls,
    reached,
    unfollowedMemberCalls,
  };
}

function defaultRead(absolute) {
  return existsSync(absolute) ? readFileSync(absolute, "utf8") : null;
}

/**
 * How a call site supplies `rowBudget`.
 *
 * `bounded` IS THE SHAPE THE GATE CAN PROVE, never the shape it falls back to,
 * and the first draft had that backwards. It asked whether the token `null`
 * appeared in the initializer and called everything else bounded, which made
 * `rowBudget: undefined` a passing answer. `undefined` is byte-for-byte the
 * builder's default, so a one-token edit cleared the gate and changed nothing at
 * runtime. A gate with a one-token bypass is worse than none, because the bypass
 * looks like compliance in a diff.
 *
 * So only two shapes are bounded: a numeric literal, and an identifier that is
 * not `undefined`, which is how every real call site spells a named budget
 * constant. Everything else is reported. That includes a conditional, because
 * `binding.mode === "loopback" ? null : MAX` genuinely can be null, and a call
 * expression, because without a type checker this gate cannot know what
 * `budgetFor(binding)` returns and "I cannot tell" must not read as "fine".
 */
function rowBudgetArgument(call) {
  for (const argument of call.arguments) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    for (const property of argument.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key = property.name;
      if (!ts.isIdentifier(key) || key.text !== "rowBudget") continue;
      return budgetShape(property.initializer);
    }
    // A spread can carry a budget this gate cannot see into. Say so rather than
    // reading the absence of a literal property as an absent budget.
    if (argument.properties.some((property) => ts.isSpreadAssignment(property))) {
      return "unprovable";
    }
  }
  return "absent";
}

function budgetShape(initializer) {
  if (ts.isNumericLiteral(initializer)) return "bounded";
  if (ts.isIdentifier(initializer)) {
    return initializer.text === "undefined" ? "absent" : "bounded";
  }
  if (initializer.kind === ts.SyntaxKind.NullKeyword) return "nullable";
  if (ts.isConditionalExpression(initializer)) {
    const whenTrue = budgetShape(initializer.whenTrue);
    const whenFalse = budgetShape(initializer.whenFalse);
    return whenTrue === "bounded" && whenFalse === "bounded" ? "bounded" : "nullable";
  }
  return "unprovable";
}

/* -------------------------------------------------------------------------- */
/* Rule 3: the daemon's ticks                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Every `managedInterval` tick, keyed by the interval constant it is scheduled
 * on, with whether its handler refuses to overlap itself.
 *
 * The key is the interval identifier rather than a line number, because a line
 * number in an acceptance file is falsified by an unrelated edit above it and a
 * gate whose keys move is a gate whose file is always stale.
 *
 * GUARD DETECTION descends the WHOLE handler argument, not just its immediate
 * statements. Six of the eight ticks are written as an async function that is
 * called at once, like `() => void (async () => { ... })()`, so the guard sits
 * two function bodies below the argument node. A test that only covered the flat
 * `() => { ... }` shape would pass while the gate reported those six as unguarded.
 */
export function daemonTicks(source, file = DAEMON_MODULE) {
  const tree = parseModule(source, file);
  const ticks = [];
  const problems = [];
  // A bare `setInterval` in the daemon is recurring work that rule 3 cannot see,
  // because it never passes through the one factory this gate reads. The
  // factory's own definition is the single legitimate use in this module. The
  // terminal has its own render loop and is deliberately out of scope: it is a
  // CLI process, not the thread that answers plane requests.
  const bareIntervals = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === INTERVAL_FACTORY
    ) {
      const [handler, every] = node.arguments;
      const line = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1;
      if (every === undefined || !ts.isIdentifier(every)) {
        // Unnamed intervals cannot be keyed, so they cannot be declared, so they
        // cannot be excused. This is a problem rather than a finding.
        problems.push(
          `${DAEMON_MODULE}:${line} schedules a ${INTERVAL_FACTORY} on an expression rather than a named constant, so it cannot be keyed`,
        );
      } else {
        const guard = handler === undefined ? "unguarded" : hasReentrancyGuard(handler);
        ticks.push({ key: every.text, line, guard, guarded: guard === "guarded" });
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "setInterval"
    ) {
      bareIntervals.push(tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(tree, visit);
  // One is `managedInterval`'s own body. A second means recurring work escaped
  // the factory, and with it rule 3 entirely.
  if (bareIntervals.length > 1) {
    problems.push(
      `${DAEMON_MODULE} calls setInterval directly at line(s) ${bareIntervals.join(", ")}; recurring work must go through ${INTERVAL_FACTORY} so rule 3 can see it`,
    );
  }
  return { ticks, problems };
}

/**
 * The guard shape every tick in this file uses: a boolean the handler returns
 * early on, sets, and RELEASES.
 *
 * All THREE are required, and the release is the one the first draft forgot. A
 * flag that is tested and set but never set back to false is not a re-entrancy
 * guard, it is a run-once latch: the tick fires, takes the flag, and every
 * subsequent tick returns immediately for the life of the process. Capture
 * silently stops. That failure is strictly worse than the overlap the guard was
 * added to prevent, it is invisible in a diff that only adds two lines, and the
 * gate as first written called it compliant.
 *
 * RECOGNISED SHAPES, named here so the next author writes one on purpose rather
 * than discovering the list by failing:
 *
 *   if (busy) return;            busy = true;    ... busy = false;
 *   if (busy) { return; }        busy = true;    ... busy = false;
 *   if (busy) return undefined;  busy = true;    ... busy = false;
 *
 * The release may sit anywhere in the handler, including a `finally` block or a
 * promise `.finally()` callback, which is where the seven guarded ticks put it.
 * The search descends the whole handler for the reason the tick shapes demand:
 * in six of them every part of the guard is two function bodies below the
 * argument node.
 */
function hasReentrancyGuard(handler) {
  const tested = new Set();
  const taken = new Set();
  const released = new Set();
  const visit = (node) => {
    if (
      ts.isIfStatement(node) &&
      ts.isIdentifier(node.expression) &&
      isBareReturn(node.thenStatement)
    ) {
      tested.add(node.expression.text);
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      if (node.right.kind === ts.SyntaxKind.TrueKeyword) taken.add(node.left.text);
      if (node.right.kind === ts.SyntaxKind.FalseKeyword) released.add(node.left.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(handler);
  for (const flag of tested) {
    if (taken.has(flag) && released.has(flag)) return "guarded";
    if (taken.has(flag)) return "never-released";
  }
  return "unguarded";
}

/** `return;` and `return undefined;` are the same statement, and a guard should
 *  not fail the gate over which one its author typed. */
function isBareReturn(statement) {
  if (ts.isReturnStatement(statement)) {
    return (
      statement.expression === undefined ||
      (ts.isIdentifier(statement.expression) && statement.expression.text === "undefined")
    );
  }
  if (ts.isBlock(statement)) {
    return (
      statement.statements.length === 1 && isBareReturn(statement.statements[0])
    );
  }
  return false;
}

/* -------------------------------------------------------------------------- */
/* Rule 4: the synchronous child processes in the daemon's reach               */
/* -------------------------------------------------------------------------- */

const CHILD_PROCESS = new Set(["node:child_process", "child_process"]);

/**
 * What child_process hands out that holds its thread until the child is gone. Here and in
 * what follows a module is a map from the names it hands out, and a function is a list of
 * the ones it can be: one, or several where nobody can see which of them is taken. The
 * default export of a builtin is the module once more.
 */
const SYNC_SPAWNS = new Map(
  ["spawnSync", "execFileSync", "execSync"].map((name) => [name, [name]]),
);
SYNC_SPAWNS.set("default", SYNC_SPAWNS);

/** The methods that load the module whose name they are given. */
const LOADERS = new Set(["require", "getBuiltinModule", "_load"]);

/** What a specifier names when there is no module of the collector behind it: a package, a
 *  builtin, or a JSON file. */
const LEAF = /^(?:node:|[^./#][^:]*$)|\.json$/;

function isImportCall(node) {
  return ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword;
}

/** The module a call names in its first argument, or null when that is not a literal. */
function specifierOf(call) {
  const [first] = call.arguments;
  return first !== undefined && ts.isStringLiteralLike(first) ? first.text : null;
}

/**
 * Every import, re-export and `import()` of a module that loads another one. `import type`
 * loads nothing. `import { type X }` does: Node takes the name out and leaves `import {}`,
 * and a daemon that is started from a checkout runs that way.
 */
function loadsOf(tree) {
  const loads = [];
  const visit = (node) => {
    if (isImportCall(node)) loads.push({ node, specifier: specifierOf(node) });
    else if (
      (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true) ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && !node.isTypeOnly)
    ) {
      loads.push({ node, specifier: node.moduleSpecifier.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return loads;
}

/** Every module that `daemon.ts` loads, with the one that leads to it and those it loads. */
function daemonReach(sourceRoot, load) {
  const problems = [];
  const reached = new Map([[DAEMON_MODULE, { from: null, loads: [] }]]);
  // A map hands out what is added to it while it is read, so it is the queue as well.
  for (const [module, { loads }] of reached) {
    const index = load(module);
    if (index === null) continue;
    for (const { node, specifier } of loadsOf(index.tree)) {
      if (specifier !== null && LEAF.test(specifier)) continue;
      // Node loads the file that is named, so `./b.js` is not the b.ts beside it.
      const target = specifier?.endsWith(".ts")
        ? resolveRelativeModule(index.file, specifier)
        : null;
      if (target === null) {
        problems.push(
          `${module}:${lineOf(index.tree, node)} loads ${
            specifier === null ? "a module by a name that is not a literal" : specifier
          }, which the walk from ${DAEMON_MODULE} cannot follow, so rule 4 does not see what is spawned there; name a .ts module of ${SOURCE_ROOT} by its relative path`,
        );
        continue;
      }
      const name = relative(sourceRoot, target);
      loads.push(name);
      if (!reached.has(name)) reached.set(name, { from: module, loads: [] });
    }
  }
  return { problems, reached };
}

/**
 * TypeScript's own answer to what a name stands for where it is read. The program behind
 * it holds one module, resolves no import and loads no library, which takes about 10 ms, so
 * only a module that can hold one of the three is asked.
 */
function scopesOf(tree) {
  return ts
    .createProgram({
      rootNames: [tree.fileName],
      options: { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest },
      host: {
        getSourceFile: () => tree,
        getDefaultLibFileName: () => "",
        getCurrentDirectory: () => "",
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
        fileExists: () => true,
        readFile: () => undefined,
        writeFile: () => {},
      },
    })
    .getTypeChecker();
}

/** What a module is written around a value that leaves it as it is: `(f)`, `f as T`, `f!`. */
function isWrapper(node) {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

function unwrapped(node) {
  return isWrapper(node) ? unwrapped(node.expression) : node;
}

/** The outermost wrapper of an expression, or the expression itself. */
function wrapped(node) {
  return isWrapper(node.parent) ? wrapped(node.parent) : node;
}

/**
 * What a function or a class is called: after the variable or the member it is the value
 * of, or else by a name of its own.
 */
function calledBy(node) {
  const holder = wrapped(node).parent;
  if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) return holder.name.text;
  const name = ts.isPropertyAssignment(holder) ? holder.name : node.name;
  if (name !== undefined) return ts.isComputedPropertyName(name) ? name.getText() : name.text;
  const byDefault =
    ts.isExportAssignment(holder) ||
    node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword) === true;
  return byDefault ? "default" : undefined;
}

/** The nearest function around a node that has a name, and that name: `Class.member` in a
 *  class, and the module where there is no such function. */
function functionAround(node) {
  for (let around = node.parent; around !== undefined; around = around.parent) {
    if (ts.isClassElement(around) && ts.isClassLike(around.parent)) {
      const member = ts.isConstructorDeclaration(around) ? "constructor" : calledBy(around);
      if (member !== undefined) {
        return { around, name: `${calledBy(around.parent) ?? "(class)"}.${member}` };
      }
    } else if (ts.isFunctionLike(around) && calledBy(around) !== undefined) {
      return { around, name: calledBy(around) };
    }
  }
  return { around: node.getSourceFile(), name: "(module)" };
}

/** The functions that a name can stand for, which for a module are all that it hands out. */
function spawnsBehind(thing, seen = new Set()) {
  if (!(thing instanceof Map)) return thing;
  if (seen.has(thing)) return [];
  seen.add(thing);
  return [...new Set([...thing.values()].flatMap((inner) => spawnsBehind(inner, seen)))];
}

/**
 * Where one module uses one of the three, and what it hands on to whoever loads it, which
 * is added to `handedOn`. `handsOut` says what the module behind a specifier hands out.
 *
 * A name is followed when its declaration gives it one of the three, or a module that has
 * them: an import, `const run = spawnSync`, a destructuring. Wherever such a name is read
 * is a use, called or not, because a function that is handed on runs somewhere. A module
 * is one only where it is handed on whole, or read by a name that nobody can see here.
 */
function syncSpawnsIn(tree, scopes, handsOut, handedOn) {
  const uses = [];
  const use = (node, thing) => {
    const { around, name } = functionAround(node);
    uses.push({ around, function: name, line: lineOf(tree, node), names: spawnsBehind(thing) });
  };

  // A member that is read by a name nobody can see here can be any of the functions.
  const member = (thing, name) => {
    if (!(thing instanceof Map)) return undefined;
    return name === null ? spawnsBehind(thing) : thing.get(name);
  };

  // `import()`, and every other call that is given child_process by its name: `require`,
  // `process.getBuiltinModule`, and what createRequire returned under any name, unless it is
  // called as a member under another one, like `this.#load`. A method of another name is
  // taken to ask about the word only, like `text.includes("child_process")`.
  const loadedBy = (call) => {
    const specifier = specifierOf(call);
    const loads =
      isImportCall(call) ||
      (CHILD_PROCESS.has(specifier) &&
        (!ts.isPropertyAccessExpression(call.expression) ||
          LOADERS.has(call.expression.name.text)));
    return specifier !== null && loads ? handsOut(specifier) : undefined;
  };

  // What an expression stands for: a function, a module, or nothing this rule is about.
  const held = (expression) => {
    if (expression === undefined) return undefined;
    const node = unwrapped(expression);
    if (ts.isIdentifier(node)) return declared(scopes.getSymbolAtLocation(node));
    if (ts.isPropertyAccessExpression(node)) return member(held(node.expression), node.name.text);
    if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression;
      return member(held(node.expression), ts.isStringLiteralLike(key) ? key.text : null);
    }
    if (ts.isAwaitExpression(node)) {
      const awaited = unwrapped(node.expression);
      return isImportCall(awaited) ? loadedBy(awaited) : undefined;
    }
    return ts.isCallExpression(node) && !isImportCall(node) ? loadedBy(node) : undefined;
  };

  const known = new Map();
  const declared = (symbol) => {
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (declaration === undefined) return undefined;
    if (!known.has(declaration)) {
      // Set before it is asked for, so that names which stand for each other come to an end.
      known.set(declaration, undefined);
      known.set(declaration, given(declaration));
    }
    return known.get(declaration);
  };

  const given = (declaration) => {
    if (ts.isTypeOnlyImportDeclaration(declaration)) return undefined;
    if (ts.isImportClause(declaration)) {
      return member(handsOut(declaration.parent.moduleSpecifier.text), "default");
    }
    if (ts.isNamespaceImport(declaration)) {
      return handsOut(declaration.parent.parent.moduleSpecifier.text);
    }
    if (ts.isImportSpecifier(declaration)) {
      const from = declaration.parent.parent.parent.moduleSpecifier.text;
      return member(handsOut(from), (declaration.propertyName ?? declaration.name).text);
    }
    if (ts.isBindingElement(declaration)) return taken(declaration);
    return ts.isVariableDeclaration(declaration) ? held(declaration.initializer) : undefined;
  };

  // What one element of a destructuring takes out of the value on the right.
  const taken = (element) => {
    if (!ts.isObjectBindingPattern(element.parent)) return undefined;
    const owner = element.parent.parent;
    const whole = ts.isBindingElement(owner) ? taken(owner) : held(owner.initializer);
    if (element.dotDotDotToken !== undefined) return whole;
    const key = element.propertyName ?? element.name;
    return member(whole, ts.isComputedPropertyName(key) ? null : key.text);
  };

  // What a node stands for where it is read. The name of a declaration or a member is not
  // read, and a wrapper is judged by what is inside it.
  const read = (node) => {
    if (isWrapper(node) || node.parent.name === node) return undefined;
    if (ts.isShorthandPropertyAssignment(node)) {
      return declared(scopes.getShorthandAssignmentValueSymbol(node));
    }
    if (ts.isBindingElement(node)) return taken(node);
    // An `import()` that nobody awaits is a promise of the module, handed on.
    if (isImportCall(node) && !ts.isAwaitExpression(wrapped(node).parent)) {
      return spawnsBehind(loadedBy(node));
    }
    return held(node);
  };

  // `typeof f` asks about a function, and `f = other` replaces it. Neither uses it. A module
  // that is only given a name here, or has one of its members read, is judged by that name
  // and that member.
  const isUsed = (node, thing) => {
    const value = wrapped(node);
    const { parent } = value;
    const isReplaced =
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      parent.left === value;
    if (isReplaced || ts.isTypeOfExpression(parent)) return false;
    const isFollowed =
      ts.isBindingElement(node) ||
      ts.isExpressionStatement(parent) ||
      ts.isVariableDeclaration(parent) ||
      (ts.isParameter(parent) && ts.isObjectBindingPattern(parent.name)) ||
      ts.isPropertyAccessExpression(parent) ||
      ts.isElementAccessExpression(parent);
    return Array.isArray(thing) || !isFollowed;
  };

  const handOn = (node, name, thing) => {
    if (thing === undefined) return;
    handedOn.set(name, thing);
    use(node, thing);
  };

  const reExport = (node) => {
    if (node.isTypeOnly) return;
    const from = node.moduleSpecifier && handsOut(node.moduleSpecifier.text);
    const clause = node.exportClause;
    if (clause === undefined) {
      const all = new Map([...(from ?? [])].filter(([name]) => name !== "default"));
      for (const [name, thing] of all) handedOn.set(name, thing);
      if (all.size > 0) use(node, all);
    } else if (ts.isNamespaceExport(clause)) {
      handOn(clause, clause.name.text, from);
    } else {
      for (const element of clause.elements) {
        if (element.isTypeOnly) continue;
        const thing =
          node.moduleSpecifier === undefined
            ? declared(scopes.getExportSpecifierLocalTargetSymbol(element))
            : member(from, (element.propertyName ?? element.name).text);
        handOn(element, element.name.text, thing);
      }
    }
  };

  const exportNames = (name) => {
    if (!ts.isIdentifier(name)) {
      for (const element of name.elements) if (element.name !== undefined) exportNames(element.name);
      return;
    }
    const thing = held(name);
    if (thing !== undefined) handedOn.set(name.text, thing);
    if (thing instanceof Map) use(name, thing);
  };

  const visit = (node) => {
    if (
      ts.isImportDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node))
    ) {
      return;
    }
    if (ts.isExportDeclaration(node)) {
      reExport(node);
      return;
    }
    if (ts.isVariableStatement(node) && isExported(node)) {
      for (const { name } of node.declarationList.declarations) exportNames(name);
    }
    if (ts.isExportAssignment(node) && held(node.expression) !== undefined) {
      handedOn.set("default", held(node.expression));
    }
    const thing = read(node);
    if (thing !== undefined && isUsed(node, thing)) use(node, thing);
    // One use can stand inside another, so what is written in this one is read as well.
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(tree, visit);
  return uses;
}

/**
 * Every use of a synchronous child process in a module that `daemon.ts` reaches, keyed by
 * the module and the function it stands in, like an acceptance entry has to be: without the
 * line, which every edit above it moves.
 */
export function daemonSpawns({
  sourceRoot,
  read = defaultRead,
  load = moduleLoader(sourceRoot, read),
  floor = SPAWN_REACH_FLOOR,
}) {
  const { problems, reached } = daemonReach(sourceRoot, load);
  for (const { module, why } of floor) {
    if (reached.has(module)) continue;
    problems.push(
      `${DAEMON_MODULE} no longer reaches ${module} through any import that the walk follows, so rule 4 has stopped covering what is there: ${why}`,
    );
  }

  const handedOut = new Map([...reached.keys()].map((module) => [module, new Map()]));
  const scopes = new Map();
  const usesIn = (module, tree) => {
    const handsOut = (specifier) => {
      if (CHILD_PROCESS.has(specifier)) return SYNC_SPAWNS;
      const target = resolveRelativeModule(resolve(sourceRoot, module), specifier);
      const names = target === null ? undefined : handedOut.get(relative(sourceRoot, target));
      return names?.size > 0 ? names : undefined;
    };
    if (!scopes.has(module)) scopes.set(module, scopesOf(tree));
    return syncSpawnsIn(tree, scopes.get(module), handsOut, handedOut.get(module));
  };

  // A module that hands one of the three on makes a use of what its importers do with that
  // name, so the modules are read again until none has anything new to hand on.
  let uses;
  let handed;
  do {
    handed = false;
    uses = [];
    for (const [module, { loads }] of reached) {
      const tree = load(module)?.tree;
      const named = tree?.text.includes("child_process") === true;
      if (!named && !loads.some((target) => handedOut.get(target).size > 0)) continue;
      const before = handedOut.get(module).size;
      for (const use of usesIn(module, tree)) {
        uses.push({ key: `${module}::${use.function}`, module, ...use });
      }
      handed ||= handedOut.get(module).size > before;
    }
  } while (handed);

  for (const [key, alike] of Map.groupBy(uses, (use) => use.key)) {
    if (new Set(alike.map((use) => use.around)).size === 1) continue;
    const { module, function: name } = alike[0];
    problems.push(
      `${module}:${linesOf(alike)} use a synchronous child process in different functions that are all called ${name}, so one declaration of ${key} would pass for each of them; give them names of their own`,
    );
  }
  return { problems, reached, uses: uses.map(({ around, ...use }) => use) };
}

function linesOf(uses) {
  return [...new Set(uses.map((use) => use.line))].join(", ");
}

/* -------------------------------------------------------------------------- */
/* Findings                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Turn the four rules' observations into keyed findings.
 *
 * A key is stable under unrelated edits: it names the module and the symbol, and
 * never a line number. `detail` carries the line so the reader can go there.
 */
const BUDGET_DETAIL = {
  absent: (call) =>
    `${call.module}:${call.line} calls ${call.builder} with no rowBudget property at all, so the builder's null default applies and the read is unbounded`,
  nullable: (call) =>
    `${call.module}:${call.line} can pass rowBudget: null to ${call.builder}, which is an unbounded read`,
  unprovable: (call) =>
    `${call.module}:${call.line} passes a rowBudget to ${call.builder} that this gate cannot prove is a number, so it cannot tell a bound from an unbounded read`,
};

export function planeWorkFindings({ reach, ticks, spawns, declared }) {
  const findings = [];

  for (const call of reach.builderCalls) {
    if (call.windowed && !call.wrapped) {
      findings.push({
        key: `inline-fold::${call.module}::${call.builder}`,
        detail: `${call.module}:${call.line} folds a window through ${call.builder} without going through ${WRAPPER}, so the fold runs on the thread that answers requests`,
      });
    }
    if (call.budgeted && call.rowBudget !== "bounded") {
      // THE SHAPE IS IN THE KEY, not only in the detail. Keyed on
      // module::builder alone, a site that regressed from `nullable` to `absent`
      // matched the standing acceptance entry and stayed green, so the gate
      // excused a strictly worse shape than the one anyone had agreed to.
      findings.push({
        key: `unbounded-read::${call.module}::${call.builder}::${call.rowBudget}`,
        detail: BUDGET_DETAIL[call.rowBudget](call),
      });
    }
  }

  for (const call of reach.readingCalls) {
    if (call.wrapped) continue;
    findings.push({
      key: `inline-fold::${call.module}::${call.reading}`,
      detail: `${call.module}:${call.line} folds a window through ${call.reading} without going through ${WRAPPER}, so the fold runs on the thread that answers requests`,
    });
  }

  const classified = new Set(declared.ticks.map((tick) => tick.key));
  for (const tick of ticks) {
    if (tick.guard === "unguarded") {
      findings.push({
        key: `unguarded-tick::${tick.key}`,
        detail: `${DAEMON_MODULE}:${tick.line} schedules work on ${tick.key} with no re-entrancy guard, so a tick that outlasts its interval runs beside itself`,
      });
    }
    if (tick.guard === "never-released") {
      findings.push({
        key: `latched-tick::${tick.key}`,
        detail: `${DAEMON_MODULE}:${tick.line} takes a guard on ${tick.key} and never sets it back to false, so the tick runs once and every later one returns immediately for the life of the process`,
      });
    }
    if (!classified.has(tick.key)) {
      findings.push({
        key: `unclassified-tick::${tick.key}`,
        detail: `${DAEMON_MODULE}:${tick.line} runs on ${tick.key}, which the acceptance file's ticks table does not classify; say whether its work needs a time budget and why`,
      });
    }
  }

  const spawnsByKey = Map.groupBy(spawns.uses, (use) => use.key);
  for (const { key } of declared.syncSpawns) spawnsByKey.delete(key);
  for (const [key, uses] of spawnsByKey) {
    const { module, function: name } = uses[0];
    const names = [...new Set(uses.flatMap((use) => use.names))].join(", ");
    findings.push({
      key: `undeclared-spawn::${key}`,
      detail: `${module}:${linesOf(uses)} uses ${names} in ${name}, and ${DAEMON_MODULE} loads that module (${loadedThrough(spawns.reached, module)}), so the thread that captures and answers requests can stand still until a tool is done; await the tool through runCapture in resources/platform/exec.ts, or declare ${key} in the acceptance file's syncSpawns table with the tools it runs, their bound, why they may be synchronous there and what would falsify that`,
    });
  }

  return findings.sort((left, right) => left.key.localeCompare(right.key));
}

/** How `daemon.ts` comes to load a module, from the module back to the daemon. */
function loadedThrough(reached, module) {
  const chain = [];
  for (let at = module; at !== null; at = reached.get(at).from) chain.push(at);
  return chain.join(" <- ");
}

/**
 * The `ticks` table is the declared half of rule 3 and `syncSpawns` is that of rule 4, and
 * both are reconciled the same way the acceptance entries are: a tick or a spawn nobody
 * declared is a finding, and a declaration of one that no longer exists is stale.
 */
export function staleDeclarations(found, declared) {
  const live = new Set(found.map(({ key }) => key));
  return declared.filter(({ key }) => !live.has(key));
}

/* -------------------------------------------------------------------------- */
/* Entry point                                                                 */
/* -------------------------------------------------------------------------- */

export function checkPlaneWork(options = {}) {
  const repositoryRoot = options.repositoryRoot ?? REPO_ROOT;
  const sourceRoot = resolve(repositoryRoot, SOURCE_ROOT);
  const read =
    options.read ??
    ((absolute) => (existsSync(absolute) ? readFileSync(absolute, "utf8") : null));

  const load = moduleLoader(sourceRoot, read);
  const reach = walkPlaneReach({ sourceRoot, read, load });
  const spawns = daemonSpawns({ sourceRoot, load });
  const problems = [...(reach.problems ?? []), ...spawns.problems];

  const daemonSource = read(resolve(sourceRoot, DAEMON_MODULE));
  let ticks = [];
  if (daemonSource === null) {
    problems.push(`${DAEMON_MODULE} is missing from ${SOURCE_ROOT}`);
  } else {
    const scanned = daemonTicks(daemonSource);
    ticks = scanned.ticks;
    problems.push(...scanned.problems);
  }

  const acceptance = readAcceptance(repositoryRoot, ACCEPTANCE_PATH);
  problems.push(...acceptance.problems);
  const declared = readDeclaredTables(repositoryRoot, options.acceptanceDocument);
  problems.push(...declared.problems);

  const findings = planeWorkFindings({ reach, ticks, spawns, declared });
  const reconciliation = reconcile(findings, acceptance.entries, CHECK_ID);
  for (const stale of staleDeclarations(ticks, declared.ticks)) {
    problems.push(
      `${ACCEPTANCE_PATH} classifies a tick on ${stale.key}, which the daemon no longer schedules; remove it`,
    );
  }
  for (const stale of staleDeclarations(spawns.uses, declared.syncSpawns)) {
    problems.push(
      `${ACCEPTANCE_PATH} declares a synchronous spawn in ${stale.key}, where no module that ${DAEMON_MODULE} loads has one; remove it`,
    );
  }

  return {
    problems,
    findings,
    reconciliation,
    ticks,
    reach,
    spawns,
    exitCode: exitCodeFor({
      problems,
      reconciliation,
      strict: options.strict === true,
    }),
  };
}

/** The tables of the acceptance file, with the fields that an entry of each must fill. */
const DECLARED_TABLES = Object.freeze({
  ticks: Object.freeze(["key", "timeBudget", "why"]),
  syncSpawns: Object.freeze(["key", "tools", "bound", "why", "falsifiedWhen"]),
});

function readDeclaredTables(repositoryRoot, provided) {
  const problems = [];
  const declared = { ticks: [], syncSpawns: [], problems };
  let parsed = provided;
  if (parsed === undefined) {
    const absolute = resolve(repositoryRoot, ACCEPTANCE_PATH);
    if (!existsSync(absolute)) return declared;
    try {
      parsed = JSON.parse(readFileSync(absolute, "utf8"));
    } catch {
      return declared;
    }
  }
  for (const [table, fields] of Object.entries(DECLARED_TABLES)) {
    if (!Array.isArray(parsed?.[table])) {
      problems.push(`${ACCEPTANCE_PATH} has no ${table} array`);
      continue;
    }
    const keys = new Set();
    for (const [index, entry] of parsed[table].entries()) {
      const missing = fields.filter(
        (field) => typeof entry?.[field] !== "string" || entry[field].trim() === "",
      );
      if (missing.length > 0) {
        problems.push(
          `${ACCEPTANCE_PATH} ${table} entry ${index} is missing ${missing.join(", ")}`,
        );
        continue;
      }
      if (keys.has(entry.key)) {
        problems.push(`${ACCEPTANCE_PATH} ${table} declares ${entry.key} twice; keep one`);
        continue;
      }
      keys.add(entry.key);
      declared[table].push(entry);
    }
  }
  return declared;
}

export function formatPlaneWork(result) {
  const lines = [];
  if (result.problems.length > 0) {
    lines.push(`Problems (${result.problems.length}):`);
    for (const problem of result.problems) lines.push(`  - ${problem}`);
    lines.push("");
  }
  lines.push(
    `Ticks: ${result.ticks.length} scheduled, ${
      result.ticks.filter((tick) => tick.guarded).length
    } re-entrancy guarded.`,
  );
  lines.push(
    `Reach: ${result.reach.reached?.size ?? 0} modules, ${
      result.reach.builderCalls?.length ?? 0
    } projection builder call sites, ${
      result.reach.readings?.size ?? 0
    } window readings, ${
      result.reach.unfollowedMemberCalls ?? 0
    } member calls the walk did not follow.`,
  );
  lines.push(
    `Synchronous spawns: ${result.spawns.uses.length} uses in ${
      new Set(result.spawns.uses.map((use) => use.key)).size
    } functions, in the ${result.spawns.reached.size} modules that ${DAEMON_MODULE} reaches.`,
  );
  lines.push("");
  lines.push(...formatAcceptanceSection(result.reconciliation, false));
  return lines.join("\n");
}

function isMain() {
  return (
    process.argv[1] !== undefined &&
    pathToFileURL(resolve(process.argv[1])).href === import.meta.url
  );
}

if (isMain()) {
  const result = checkPlaneWork({ strict: process.argv.includes("--strict") });
  const report = formatPlaneWork(result);
  if (result.exitCode === 0) {
    console.log(report);
    console.log(
      "Local plane work: no undeclared inline folds, unbounded reads, unguarded ticks, or synchronous spawns.",
    );
  } else {
    console.error(report);
    process.exitCode = 1;
  }
}

export const GATE_SOURCE = fileURLToPath(import.meta.url);
