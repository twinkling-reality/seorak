/**
 * What the exit code of a whole command line says about the checks in it.
 *
 * Every simple command may end with 0 or not, so the line is followed through all of
 * its outcomes at once, by the shell's own rules for `&&`, `||`, `;`, pipes, `set -e`
 * and `exit`. A check passed when it did so in every outcome that ends like the line
 * did, and it failed when it did that in every one of them. Everything else is not
 * known. A wrong pass is the worst thing this file can say.
 *
 * Reads CONTENT in memory and returns closed enums only.
 */
import type { UndoKind, VerificationCheckKind } from "@seorak/types";
import { VERIFICATION_CHECK_KINDS } from "@seorak/types";
import { changesTool, setsVariables, stepOf, undoOf, type Check, type Step } from "./programs.ts";
import { parseCommandLine, UnreadableLine, type Node } from "./parse.ts";

/** How the whole line ended: its exit code, or as much of that as the agent tells. */
export type LineEnd = number | "failed" | "unknown" | "not-started";

export interface CheckResult {
  /** Absent when it cannot be told that a check ran. */
  kind?: VerificationCheckKind;
  /** Absent when the check ran and its result cannot be told. */
  passed?: boolean;
  /** The other kinds of which every check in the line certainly passed. */
  alsoPassed?: VerificationCheckKind[];
  /** The other kinds that ran, or may have run, without a result anyone can tell. */
  unresolved?: VerificationCheckKind[];
}

/** `p`assed, `f`ailed, `u`: ran without a result anyone can tell, `-`: did not run. */
type Outcome = "p" | "f" | "u" | "-";

/** How the last command ended. */
interface Status {
  ok: boolean;
  /** The checks of the command that a failure has its code from. */
  by: readonly number[];
}

interface State extends Status {
  /** `exit`, `exec` or `set -e` ended this shell. */
  ended: boolean;
  errexit: boolean;
  pipefail: boolean;
  outcomes: readonly Outcome[];
  /** Variables that hold an exit code (`code=$?`). */
  codes: Readonly<Record<string, Status>>;
}

interface Context {
  /** The code decides what runs next (`a && ..`, `! a`), so `set -e` ignores it. */
  condition: boolean;
  inPipe: boolean;
  /** The last command of a pipe, which zsh runs in the shell itself. */
  endsPipe?: boolean;
}

const NONE: readonly number[] = [];
/** More names in one command than anyone types are followed as one. */
const MAX_CULPRITS = 8;
/** What following one line may cost: states made, each as long as the list of its checks. */
const MAX_WORK = 300_000;
/** The command did not come to its end: a time limit, a closed terminal, Ctrl-C, a kill, or a
 *  crash of its own (134 is also what Node ends with when it runs out of memory). */
const CUT_OFF_CODES: ReadonlySet<number> = new Set([
  124, 129, 130, 132, 133, 134, 135, 136, 137, 139, 143,
]);
/** The command never started: not found, not executable, `timeout` or npm gave up first. */
const NOT_STARTED_CODES: ReadonlySet<number> = new Set([125, 126, 127, 254]);

interface PreparedLine {
  tree: Node;
  steps: Map<Node, Exclude<Step, { type: "unreadable" }>>;
  bodies: Map<Node, Node>;
  checks: Check[];
  firstCheck: Map<Node, number>;
  /** Kinds that run inside `$(..)`, where nothing says how they ended. */
  hidden: Set<VerificationCheckKind>;
  /** A shell on Linux takes `\r` for a part of the word before it, so what ran is not sure. */
  windowsLines: boolean;
  /** A `\r` alone at the end is a command there, which is not found whatever the check did. */
  loneReturn: boolean;
  /** Shells differ in what the line does, so it is not followed. */
  unsure: boolean;
}

function prepare(line: string): PreparedLine {
  const prepared: PreparedLine = {
    tree: parseCommandLine(line),
    steps: new Map(),
    bodies: new Map(),
    checks: [],
    firstCheck: new Map(),
    hidden: new Set(),
    windowsLines: line.trimEnd().includes("\r"),
    loneReturn: /[;&\n][ \t]*\r/.test(line.slice(line.trimEnd().length - 1)),
    unsure: false,
  };
  const visit = (node: Node, depth: number, background = false): void => {
    switch (node.type) {
      case "command": {
        const step = stepOf(node.words);
        const settings = [
          ...node.words.map(({ text }) => text),
          ...node.assignments.map(({ name, value }) => `${name}=${value.text}`),
        ];
        if (step.type === "unreadable" || settings.some(changesTool)) throw new UnreadableLine();
        // Bash refuses the option `e` with a carriage return behind it.
        if (step.type === "set" && line.includes("\r")) prepared.unsure = true;
        // zsh ends the whole line for these, also behind an `&`.
        const endsShell = step.type === "exit" || ("replaces" in step && step.replaces === true);
        if (background && (endsShell || node.words.length === 0)) prepared.unsure = true;
        for (const word of [...node.words, ...node.assignments.map(({ value }) => value)]) {
          for (const inner of word.inside ?? []) kindsInside(inner, prepared.hidden, depth + 1);
        }
        prepared.steps.set(node, step);
        if (step.type === "check") {
          prepared.firstCheck.set(node, prepared.checks.length);
          prepared.checks.push(...step.checks);
        }
        if (step.type === "shell") {
          if (depth >= 4) throw new UnreadableLine();
          const body = parseCommandLine(step.line);
          prepared.bodies.set(node, body);
          visit(body, depth + 1);
        }
        break;
      }
      case "pipeline":
        for (const stage of node.stages) visit(stage, depth, background);
        break;
      case "and":
      case "or":
        visit(node.left, depth, background);
        visit(node.right, depth, background);
        break;
      case "list":
        for (const item of node.items) visit(item.node, depth, background || item.background);
        break;
      case "group":
        visit(node.body, depth, background && !node.subshell);
        break;
    }
  };
  visit(prepared.tree, 0);
  return prepared;
}

function kindsInside(node: Node, found: Set<VerificationCheckKind>, depth: number): void {
  if (depth > 4) throw new UnreadableLine();
  switch (node.type) {
    case "command": {
      const step = stepOf(node.words);
      if (step.type === "check") for (const { kind } of step.checks) found.add(kind);
      if (step.type === "shell") kindsInside(parseCommandLine(step.line), found, depth + 1);
      for (const word of [...node.words, ...node.assignments.map(({ value }) => value)]) {
        for (const inner of word.inside ?? []) kindsInside(inner, found, depth + 1);
      }
      break;
    }
    case "pipeline":
      for (const stage of node.stages) kindsInside(stage, found, depth);
      break;
    case "and":
    case "or":
      kindsInside(node.left, found, depth);
      kindsInside(node.right, found, depth);
      break;
    case "list":
      for (const item of node.items) kindsInside(item.node, found, depth);
      break;
    case "group":
      kindsInside(node.body, found, depth);
      break;
  }
}

/** Whether `{ .. }` stands in what decides the next command. */
const holdsGroup = (node: Node): boolean =>
  node.type === "and" || node.type === "or"
    ? holdsGroup(node.left) || holdsGroup(node.right)
    : node.type === "group" && !node.subshell;

const keyOf = ({ ok, by, ended, errexit, pipefail, outcomes, codes }: State): string =>
  `${ok}${by}${ended}${errexit}${pipefail}${outcomes.join("")}${JSON.stringify(codes)}`;

/** Every way the line can end. `misses`: also those in which a folder is missing.
 *  `condition`: the agent put a `&&` behind the whole line, so `set -e` in it does nothing.
 *  `traces`: each state knows whose code it ended with. That makes more states, so it gets a
 *  third of the work: a line that is too long for it is followed once more without it. */
function follow(line: PreparedLine, misses: boolean, condition: boolean, traces: boolean): State[] {
  if (line.unsure) throw new UnreadableLine();
  /** `set -e` ends the shell on a failure that decides nothing. */
  const settle = (state: State, context: Context): State =>
    !state.ok && state.errexit && !context.condition ? { ...state, ended: true } : state;

  const limit = traces ? MAX_WORK / 3 : MAX_WORK;
  let work = 0;
  const distinct = (states: State[]): State[] => {
    work += states.length * (4 + line.checks.length);
    if (work > limit) throw new UnreadableLine();
    if (states.length === 1) return states;
    return [...new Map(states.map((state) => [keyOf(state), state])).values()];
  };

  /** Equal states are merged after every node, or their number doubles with each link. */
  const run = (node: Node, from: State, context: Context): State[] => {
    if (from.ended) return [from];
    return distinct(follows(node, from, context));
  };

  const follows = (node: Node, from: State, context: Context): State[] => {
    switch (node.type) {
      case "list": {
        let states = [from];
        if (node.items.length === 0) return [from];
        for (const { node: item, background } of node.items) {
          states = distinct(
            states.flatMap((state) => {
              if (state.ended) return [state];
              if (!background) return run(item, state, context);
              return run(item, state, { condition: context.condition, inPipe: false }).map(
                (after) => ({
                  ...state,
                  ok: true,
                  by: NONE,
                  outcomes: after.outcomes.map((outcome, index) =>
                    outcome === state.outcomes[index] ? outcome : "u",
                  ),
                }),
              );
            }),
          );
        }
        return states;
      }
      case "and":
      case "or": {
        const left = run(node.left, from, { ...context, condition: true });
        // zsh forgets `set -e` behind a group that decides what runs next.
        if (holdsGroup(node.left)) {
          left.push(...left.filter(({ errexit }) => errexit).map((state) => ({ ...state, errexit: false })));
        }
        return left.flatMap((state) =>
          state.ended || state.ok !== (node.type === "and") ? [state] : run(node.right, state, context),
        );
      }
      case "pipeline":
        return pipeline(node, from, context);
      case "group": {
        const states = node.subshell
          ? run(node.body, from, { ...context, inPipe: false, endsPipe: false }).map((state) =>
              settle({ ...from, ok: state.ok, by: state.by, outcomes: state.outcomes }, context),
            )
          : run(node.body, from, context);
        return node.mayNotStart
          ? [...states, settle({ ...from, ok: false, by: NONE }, context)]
          : states;
      }
      case "command":
        return command(node, from, context).map((state) =>
          state.ended ? state : settle(state, context),
        );
    }
  };

  const pipeline = (
    node: Extract<Node, { type: "pipeline" }>,
    from: State,
    context: Context,
  ): State[] => {
    const condition = context.condition || node.negated;
    const inPipe = context.inPipe || node.stages.length > 1;
    /** `all`: how the pipe ends with `pipefail`, which is as its last stage that failed. */
    let states: { state: State; all: Status }[] = [{ state: from, all: { ok: true, by: NONE } }];
    node.stages.forEach((stage, index) => {
      const step = stage.type === "command" ? line.steps.get(stage) : undefined;
      const next = new Map<string, { state: State; all: Status }>();
      for (const { state, all } of states) {
        for (const after of run(
          stage,
          { ...state, ok: from.ok, by: from.by },
          { condition, inPipe, endsPipe: inPipe && index === node.stages.length - 1 },
        )) {
          // Later stages of a pipe read what is piped to them, so they do not fail alone.
          const reads =
            index > 0 &&
            step?.type === "filter" &&
            step.mayFail !== true &&
            !(stage.type === "command" && stage.mayNotStart);
          if (reads && !after.ok) continue;
          const { ok, by, outcomes } = after;
          const kept = node.stages.length === 1 ? after : { ...from, ok, by, outcomes };
          const entry = { state: kept, all: ok ? all : { ok, by } };
          next.set(`${entry.all.ok}${entry.all.by}${keyOf(kept)}`, entry);
        }
      }
      states = [...next.values()];
    });
    return states.map(({ state, all }) => {
      if (state.ended) return state;
      const { ok, by } = from.pipefail && node.stages.length > 1 ? all : state;
      const status = node.negated ? { ok: !ok, by: NONE } : { ok, by };
      return settle({ ...state, ...status }, { ...context, condition });
    });
  };

  const command = (
    node: Extract<Node, { type: "command" }>,
    before: State,
    context: Context,
  ): State[] => {
    const from = setsVariables(node.words) ? { ...before, codes: {} } : before;
    const passed = { ...from, ok: true, by: NONE };
    const failed = { ...from, ok: false, by: NONE };
    const refused = [...node.words, ...node.assignments.map(({ value }) => value)].some(
      (word) => word.zshMayRefuse,
    );
    const unstarted = [
      ...(node.mayNotStart || refused ? [failed] : []),
      ...(refused ? [{ ...failed, ended: true }] : []),
    ];

    if (node.words.length === 0) {
      const codes = { ...from.codes };
      let sets = false;
      for (const { name, value } of node.assignments) {
        delete codes[name];
        // zsh keeps `status` for itself and refuses to assign it.
        if (value.parameter === "?" && name !== "status") codes[name] = { ok: from.ok, by: from.by };
        sets ||= value.substitution;
      }
      return [
        { ...passed, codes },
        ...(sets ? [{ ...failed, codes }] : []),
        ...unstarted,
      ];
    }

    const step = line.steps.get(node)!;
    if (context.endsPipe === true && "replaces" in step && step.replaces === true) throw new UnreadableLine();
    switch (step.type) {
      case "ok":
        return [passed, ...(misses && step.mayMiss === true ? [failed] : []), ...unstarted];
      case "fails":
        return [failed];
      case "exit": {
        if (context.inPipe) throw new UnreadableLine();
        const own = (ok: boolean): Status => ({ ok, by: NONE });
        const status =
          step.code === "last"
            ? from
            : typeof step.code === "boolean"
              ? own(step.code)
              : from.codes[step.code.variable];
        return (status === undefined ? [own(true), own(false)] : [status]).map(({ ok, by }) => ({
          ...from,
          ok,
          by,
          ended: true,
        }));
      }
      case "set":
        if (context.inPipe) throw new UnreadableLine();
        return [
          {
            ...passed,
            errexit: step.errexit ?? from.errexit,
            pipefail: step.pipefail ?? from.pipefail,
          },
        ];
      case "shell": {
        const inner: State = {
          ...passed,
          errexit: step.errexit,
          pipefail: step.pipefail,
          codes: {},
        };
        return [
          ...run(line.bodies.get(node)!, inner, { condition: false, inPipe: false }).map(
            ({ ok, by, outcomes }) => ({ ...from, ok, by, outcomes, ended: step.replaces }),
          ),
          ...(step.mayMiss === true ? [failed] : []),
          ...unstarted,
        ];
      }
      case "check": {
        const first = line.firstCheck.get(node)!;
        const mark = (outcomeOf: (check: Check) => Outcome): readonly Outcome[] =>
          from.outcomes.map((outcome, index) => {
            const check = step.checks[index - first];
            if (check === undefined) return outcome;
            const now = outcomeOf(check);
            // The same command a second time, in a loop of `||`: keep the worse one.
            return outcome === "-" ? now : "u";
          });
        // One of several checks failed (`make lint test`). With other work among them it may
        // have been no check.
        const culprits: ((check: Check) => Outcome)[] =
          step.otherWork || step.checks.length > MAX_CULPRITS
            ? [() => "u"]
            : step.checks.map((culprit) => (check) =>
                step.checks.length === 1 || check === culprit ? "f" : "u",
              );
        return [
          { ...passed, ended: step.replaces, outcomes: mark((c) => (c.zeroPasses ? "p" : "u")) },
          ...culprits.map((outcomeOf) => ({
            ...failed,
            by: traces ? step.checks.map((_, index) => first + index) : NONE,
            ended: step.replaces,
            outcomes: mark(outcomeOf),
          })),
          ...unstarted,
        ];
      }
      case "filter":
      case "other":
        return [
          { ...passed, ended: step.replaces === true },
          { ...failed, ended: step.replaces === true },
          ...unstarted,
        ];
    }
  };

  const start: State = {
    ok: true,
    by: NONE,
    ended: false,
    errexit: false,
    pipefail: false,
    outcomes: line.checks.map(() => "-" as const),
    codes: {},
  };
  return run(line.tree, start, { condition, inPipe: false });
}

/** What `set -e` does in a command of an agent. It is ignored where the agent puts a `&&`
 *  behind the command. Where nobody knows, a line that ended with 0 has to be a pass both ways. */
export type Errexit = "holds" | "ignored" | "unknown";

/** What an end says before the line is looked at. */
export function meaningOf(end: LineEnd): "zero" | "failed" | "unknown" | "not-started" {
  if (typeof end !== "number") return end;
  if (end === 0) return "zero";
  if (NOT_STARTED_CODES.has(end)) return "not-started";
  // No command ends below 0: an agent writes that for one that it cut off.
  return end < 0 || CUT_OFF_CODES.has(end) ? "unknown" : "failed";
}

/**
 * The check a command line ran and what its end says about it, or undefined when it
 * cannot be told that one ran.
 */
export function checkResult(
  commandLine: string,
  end: LineEnd,
  errexit: Errexit = "holds",
): CheckResult | undefined {
  return answersOf(commandLine, errexit)?.answer(end);
}

/** What any end says about a line, read once, and the codes its checks give a meaning of
 *  their own. Undefined for a line without a check. */
export function answersOf(
  commandLine: string,
  errexit: Errexit = "holds",
): { answer(end: LineEnd): CheckResult | undefined; otherCodes: number[] } | undefined {
  const readable = <T>(read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      if (error instanceof UnreadableLine) return undefined;
      throw error;
    }
  };
  const line = readable(() => prepare(commandLine));
  if (line === undefined || line.checks.length + line.hidden.size === 0) return undefined;
  // A folder that a `cd` does not find makes a pass uncertain. It says nothing against a
  // failure, or against the run itself: that would hide every check behind a `cd web &&`.
  const followed = new Map<boolean, readonly State[] | undefined>();
  const statesOf = (misses: boolean): readonly State[] | undefined => {
    if (!followed.has(misses)) {
      const conditions = errexit === "unknown" ? [false, true] : [errexit === "ignored"];
      const read = (traces: boolean) =>
        readable(() => conditions.flatMap((condition) => follow(line, misses, condition, traces)));
      // What passed and what failed is told of a line that is too long to trace, too.
      followed.set(misses, read(true) ?? read(false));
    }
    return followed.get(misses);
  };
  const mayMiss = [...line.steps.values()].some((step) => step.type === "ok" && step.mayMiss === true);
  return {
    answer: (end) => {
      const states = statesOf(false);
      const all = states !== undefined && mayMiss ? statesOf(true) : states;
      const known = states === undefined ? undefined : answer(line, states, all, end);
      const unresolved = unresolvedIn(line, states, all, end, known);
      return unresolved.length === 0 ? known : { ...known, unresolved };
    },
    otherCodes: line.checks.flatMap(({ otherCodes }) => otherCodes ?? []),
  };
}

function answer(
  line: PreparedLine,
  states: readonly State[],
  /** Also those in which a folder is missing, or undefined when they are too many. */
  all: readonly State[] | undefined,
  end: LineEnd,
): CheckResult | undefined {
  const means = meaningOf(end);
  if (means === "not-started") return undefined;
  if (means === "unknown") {
    // It could have been cut off in the first of several checks, so only that one ran.
    const first = line.checks[0];
    const ran = states.length > 0 && states.every(({ outcomes }) => outcomes[0] !== "-");
    return ran && first !== undefined ? { kind: first.kind } : undefined;
  }

  const zero = means === "zero";
  const possible = states.filter(({ ok }) => ok === zero);
  if (possible.length === 0) return undefined;
  const ofKind = (kind: VerificationCheckKind): number[] =>
    line.checks.flatMap((check, index) => (check.kind === kind ? [index] : []));

  if (!zero) {
    for (const kind of VERIFICATION_CHECK_KINDS) {
      const failed = ofKind(kind).filter(
        (index) =>
          typeof end !== "number" || line.checks[index]!.otherCodes?.includes(end) !== true,
      );
      if (
        failed.length > 0 &&
        possible.every(({ outcomes }) => failed.some((index) => outcomes[index] === "f"))
      ) {
        return { kind, passed: false };
      }
    }
    // In every outcome a check failed, only not the same one (`npm run lint && npm test`).
    // That failure must reach the verdict, so it is stored as the strongest kind that may
    // have failed: only a pass of that kind ends it, and this line stores one when it
    // passes. The price: a failed lint in front of the tests is counted as a failed test.
    const failing = (outcomes: readonly Outcome[]): number[] =>
      line.checks.flatMap(({ otherCodes }, index) =>
        outcomes[index] === "f" && !(typeof end === "number" && otherCodes?.includes(end))
          ? [index]
          : [],
      );
    if (possible.every(({ outcomes }) => failing(outcomes).length > 0)) {
      const kinds = possible.flatMap(({ outcomes }) =>
        failing(outcomes).map((index) => line.checks[index]!.kind),
      );
      return { kind: VERIFICATION_CHECK_KINDS.find((kind) => kinds.includes(kind))!, passed: false };
    }
    // What failed may be no check at all (`npm ci && npm test`). The call keeps its error,
    // and `unresolvedIn` names the check that it may have been.
    return undefined;
  }

  if (all === undefined) return undefined;
  const certain = all.filter(({ ok }) => ok);
  // `cd web || exit 0; npm test` says itself that there may be nothing to test.
  const leaves = ({ ended, outcomes }: State): boolean =>
    ended && outcomes.every((outcome) => outcome === "-");
  if (certain.some(leaves)) return undefined;
  const passed = VERIFICATION_CHECK_KINDS.filter((kind) => {
    const indexes = ofKind(kind);
    return (
      !line.windowsLines &&
      !line.hidden.has(kind) &&
      indexes.length > 0 &&
      certain.every(({ outcomes }) => indexes.every((index) => outcomes[index] === "p"))
    );
  });
  const ran = VERIFICATION_CHECK_KINDS.find((kind) => {
    const indexes = ofKind(kind);
    return (
      indexes.length > 0 &&
      possible.every(({ outcomes }) => indexes.some((index) => outcomes[index] !== "-"))
    );
  });
  if (ran === undefined) return undefined;
  const alsoPassed = passed.filter((kind) => kind !== ran);
  // A stronger kind that may have run and failed keeps the result of this one open.
  const strongest = [...line.checks.map(({ kind }) => kind), ...line.hidden].every(
    (kind) => VERIFICATION_CHECK_KINDS.indexOf(kind) >= VERIFICATION_CHECK_KINDS.indexOf(ran),
  );
  return {
    kind: ran,
    ...(strongest && passed.includes(ran) ? { passed: true } : {}),
    ...(alsoPassed.length > 0 ? { alsoPassed } : {}),
  };
}

/**
 * The kinds in the line that `known` says nothing of, though a check of theirs may have failed.
 * A line that failed names one, the strongest: the next line that passes seldom holds the
 * others too, and it would leave them open. For the same reason it names none that is weaker
 * than the check that is known to have failed.
 */
function unresolvedIn(
  line: PreparedLine,
  states: readonly State[] | undefined,
  /** Also those in which a folder is missing: a check may run only then. Undefined when they
   *  are too many to follow, and then any check of the line may have failed. */
  all: readonly State[] | undefined,
  end: LineEnd,
  known: CheckResult | undefined,
): VerificationCheckKind[] {
  const means = meaningOf(end);
  /** The code is that of this check, and says that it did not start or could not do its work. */
  const isOtherCode = (index: number, { by }: State): boolean =>
    by.includes(index) &&
    (means === "not-started" ||
      (typeof end === "number" && line.checks[index]!.otherCodes?.includes(end) === true));
  const fits = ({ ok }: State): boolean => means === "unknown" || ok === (means === "zero");
  // None fits when a setting that is not in the line decided, as `pipefail` in a profile. A
  // folder that is missing would fit a failure too, and it would hide that.
  const possible = states?.some(fits) === true ? all?.filter(fits) : all;
  const unsure = line.windowsLines || (line.loneReturn && means === "not-started");
  const open = VERIFICATION_CHECK_KINDS.filter(
    (kind) =>
      line.hidden.has(kind) ||
      line.checks.some(
        (check, index) =>
          check.kind === kind &&
          (unsure ||
            possible === undefined ||
            possible.some((state) =>
              means === "unknown"
                ? state.outcomes[index] !== "-"
                : /[fu]/.test(state.outcomes[index]!) && !isOtherCode(index, state),
            )),
      ),
  );
  const strength = (kind: VerificationCheckKind) => VERIFICATION_CHECK_KINDS.indexOf(kind);
  const failed = known?.kind;
  if (means === "failed" || means === "not-started") {
    return open.slice(0, 1).filter((kind) => failed === undefined || strength(kind) < strength(failed));
  }
  return open.filter(
    (kind) => kind !== known?.kind && known?.alsoPassed?.includes(kind) !== true,
  );
}

/** The work a command line threw away with git, or undefined. A mention is not a run. */
export function undoKindOf(commandLine: string): UndoKind | undefined {
  const found = new Set<UndoKind>();
  try {
    const visit = (node: Node, depth: number): void => {
      switch (node.type) {
        case "command": {
          const undo = undoOf(node.words);
          if (undo !== undefined) found.add(undo);
          const step = stepOf(node.words);
          if (step.type === "shell" && depth < 4) visit(parseCommandLine(step.line), depth + 1);
          break;
        }
        case "pipeline":
          for (const stage of node.stages) visit(stage, depth);
          break;
        case "and":
        case "or":
          visit(node.left, depth);
          visit(node.right, depth);
          break;
        case "list":
          for (const item of node.items) visit(item.node, depth);
          break;
        case "group":
          visit(node.body, depth);
          break;
      }
    };
    visit(parseCommandLine(commandLine), 0);
  } catch (error) {
    if (error instanceof UnreadableLine) return undefined;
    throw error;
  }
  // The most destructive one stands for the line.
  return (["reset-hard", "revert", "clean", "restore"] as const).find((kind) => found.has(kind));
}
