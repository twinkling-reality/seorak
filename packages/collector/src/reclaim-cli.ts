/**
 * `seorak reclaim <command>`: the footprint's terminal verbs (ADR 011, 8d).
 *
 * - `plan`, and a bare `seorak reclaim`: what can be fixed, read from the
 *   plane's own queries without HTTP, so the plane need not be running.
 *   It writes only what every plane read writes (the salt and the minted
 *   refs), and nothing before the first scan.
 * - `clean`, `trash`, `remove-worktree`, `clear-lock`: queue a fix for one
 *   row from a terminal outside an agent session, through the action queue
 *   validator (`actions/request.ts`) with `source: "terminal"`, without HTTP.
 * - `run`: carries out what is queued, through the runner, and says what each
 *   request met. The runner decides every bound and refusal: this file only
 *   reads `--max`'s syntax, so the two cannot differ.
 * - `log`: what each run did, newest first, from every audit file, the
 *   rotated ones included, streamed through the audit's one reader
 *   (audit-files.ts `forEachAuditLine`), never a second one.
 * - `doctor`: what can stop the runner (reclaim-doctor.ts).
 *
 * Each command checks its own flags here. `cli.ts` loads this module only
 * through `import()`, so nothing it imports reaches any other command.
 */

import { lstatSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";
import {
  ACTION_EFFECT,
  CONFIRM_WORDS,
  FIX_LABELS,
  FIX_VIA_EFFECT,
  fixLabel,
  formatBytes,
  groupLine,
  isResourceNeedsReviewReason,
  lastOutcomeWords,
  readLastOutcome,
  REASON_WORDS,
  RESOURCE_KINDS,
  RESOURCE_READ_LIMITS,
  RESOURCE_REF_PATTERN,
  rowOffer,
  rowSize,
  SIZE_UNIT_BYTES,
  STATE_WORDS,
  type ResourceFixAction,
  type ResourceKind,
  type ResourceNeedsReviewReason,
  type ResourceRow,
} from "@seorak/types";
import { forEachAuditLine, readAuditFileTail, readRotatedAudits } from "./actions/audit-files.ts";
import { defaultTempRoot, registeredCheckoutTops } from "./actions/kinds.ts";
import { queueResourceActionRequest, ResourceActionRefused } from "./actions/request.ts";
import {
  RECLAIM_RUN_LIMITS,
  runReclaim,
  type EffectiveRunBounds,
  type ReclaimRunOptions,
  type ReclaimRunResult,
  type RequestDescription,
  type RunBounds,
  type RunCeilingRefusal,
} from "./actions/runner.ts";
import {
  LOCAL_OWNER_RESOURCE_READER,
  LocalResourceInputError,
  queryLocalFootprint,
  queryLocalResources,
  type LocalCapacityReader,
} from "./local-resource-queries.ts";
import { actionAuditPath, actionsDirectory, LAUNCHD_LABEL } from "./paths.ts";
import { defaultDoctorReaders, doctorExitCode, doctorFolders, doctorJson, formatDoctor, readDoctor, type DoctorReaders } from "./reclaim-doctor.ts";
import {
  ACK_NOT_NEEDED,
  AGENT_SESSION,
  DOCTOR_POINTER,
  DRY_RUN_COPY,
  DRY_RUN_OUTCOME_WORDS,
  GIT_RUNNING_COPY,
  JOURNAL_PRUNED_COPY,
  LIVE_RUN_DRY_COPY,
  LOCKED_NOT_LIVE,
  LOG_POINTER,
  MEMBER_OUTCOME_WORDS,
  MEMBER_SKIP_WORDS,
  NOT_A_TERMINAL,
  NOT_QUEUED,
  QUEUE_REFUSED_WORDS,
  QUEUED,
  REFUSED_WORDS,
  REMAINDERS_COPY,
  REQUEST_OUTCOME_WORDS,
  REQUEST_REASON_WORDS,
  STILL_QUEUED_MANY,
  STILL_QUEUED_ONE,
  TIME_BOUND_FIRST,
  TIME_BOUND_REACHED,
  UNREADABLE_AUDIT_MANY,
  UNREADABLE_AUDIT_ONE,
  VERB_ACTIONS,
  type ReclaimQueueVerb,
} from "./reclaim-words.ts";
import { loadRegistry } from "./registry.ts";
import { skippedRepositoriesNote } from "./resources/skipped.ts";
import { openResourceStoreReadOnly } from "./resources/store.ts";

export interface ReclaimQueueStreams {
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: { isTTY?: boolean };
}

export interface ReclaimCliDeps {
  env: Readonly<Record<string, string | undefined>>;
  /** The doctor's reads; built only when `doctor` runs, since building them asks whether the streams are terminals. */
  readers?: DoctorReaders;
  /** Terminal streams for queueing verbs; read only when a queueing verb checks whether it is at a terminal. */
  streams?: ReclaimQueueStreams;
  out: (text: string) => void;
  err: (text: string) => void;
  /** The user the audit must belong to for `log` to read it. */
  uid: number;
  /** The runner; tests hand in one that reads their sandbox's processes, never this machine's. */
  runReclaim: (options: ReclaimRunOptions) => Promise<ReclaimRunResult>;
  /** Action queue writer; defaults to `queueResourceActionRequest`. */
  queue?: typeof queueResourceActionRequest;
  /** Clock for queueing verbs; defaults to `() => new Date()`. */
  now?: () => Date;
}

function defaultDeps(): ReclaimCliDeps {
  return {
    env: process.env,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
    uid: process.getuid?.() ?? -1,
    runReclaim,
  };
}

type Flags = Readonly<Record<string, string | boolean>>;

/**
 * A command's flags: each switch takes no value, and each value flag needs
 * one, said by its message when it has none. A value flag with a null message
 * is read by the command itself.
 */
interface FlagSpec {
  switches: readonly string[];
  values: Readonly<Record<string, string | null>>;
}

/** True when the positionals and flags are ones `verb` takes; otherwise says why and returns false. */
function flagsTaken(verb: string, positionals: readonly string[], flags: Flags, spec: FlagSpec, deps: ReclaimCliDeps): boolean {
  if (positionals.length > 0) {
    deps.err(`✘ unexpected reclaim ${verb} argument: ${positionals[0]}\n`);
    return false;
  }
  for (const [name, value] of Object.entries(flags)) {
    if (spec.switches.includes(name)) {
      if (value !== true) {
        deps.err(`✘ --${name} does not take a value\n`);
        return false;
      }
    } else if (Object.hasOwn(spec.values, name)) {
      const missing = spec.values[name];
      if (missing !== null && missing !== undefined && (value === true || value === "")) {
        deps.err(`✘ ${missing}\n`);
        return false;
      }
    } else {
      deps.err(`✘ unknown reclaim ${verb} flag: --${name}\n`);
      return false;
    }
  }
  return true;
}

/** The collector's state directory, by the runner's own rule: `SEORAK_DIR`, else `~/.seorak`. */
function stateDirectory(env: Readonly<Record<string, string | undefined>>): string {
  const home = env.HOME ?? homedir();
  if (!isAbsolute(home)) throw new Error("HOME must be an absolute path");
  const directory = env.SEORAK_DIR ?? `${home}/.seorak`;
  if (!isAbsolute(directory)) throw new Error("the state directory must be an absolute path");
  return normalize(resolve(directory));
}

// ---------------------------------------------------------------------------
// Sizes, counts and bounds, as the terminal says them
// ---------------------------------------------------------------------------

/** A size as the web's Footprint section says it: the one formatter in `@seorak/types`, binary units labelled GB and MB. */
const formatSize = formatBytes;

const formatCount = (count: number) => count.toLocaleString("en-US");
const formatMs = (ms: number) => `${formatCount(ms / 1_000)} s`;
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`;

/** What each bound is called on the command line. */
const BOUND_NAMES = { items: "items", bytes: "bytes", wallMs: "time" } as const;
const BOUND_DEFAULTS = { items: RECLAIM_RUN_LIMITS.itemsMax, bytes: RECLAIM_RUN_LIMITS.bytesMax, wallMs: RECLAIM_RUN_LIMITS.wallMs } as const;

/**
 * A bound's value in the units `--max` reads: a count, seconds, or a size with
 * its exact bytes beside it, since a size printed to a tenth of a GB reads
 * back a tenth's floor away from itself. Every bound this file says goes
 * through here.
 */
function boundWords(bound: keyof typeof BOUND_NAMES, value: number): string {
  if (bound === "items") return formatCount(value);
  if (bound === "bytes") return `${formatSize(value)} (${formatCount(value)} bytes)`;
  return formatMs(value);
}

/** "Bounds raised: ..." for each bound raised past its default, with the default beside it. */
function boundsRaised(bounds: Pick<EffectiveRunBounds, "items" | "bytes" | "wallMs" | "raised">): string {
  const said = bounds.raised.map((key) => `${BOUND_NAMES[key]} ${boundWords(key, bounds[key])}, default ${boundWords(key, BOUND_DEFAULTS[key])}`);
  return `Bounds raised: ${said.join("; ")}`;
}

/** A raise the runner refused above its ceiling, in the units `--max` reads, never the runner's own names. */
function ceilingWords(above: RunCeilingRefusal): string {
  return `the ${BOUND_NAMES[above.bound]} bound may be raised to at most ${boundWords(above.bound, above.ceiling)}, not ${boundWords(above.bound, above.asked)}`;
}

/** A code's words from its table, or, for a code this version has no words for, a sentence saying so. */
function said(table: Readonly<Record<string, string>>, code: unknown, what: string): string {
  return typeof code === "string" && Object.hasOwn(table, code) ? table[code]! : `An ${what} this version of Seorak has no words for`;
}

/** A request's outcome and reason, as one or two sentences; a dry run's outcome as what a run would do. */
function outcomeSentence(outcome: unknown, reason: unknown, dryRun = false): string {
  const first = `${said(dryRun ? DRY_RUN_OUTCOME_WORDS : REQUEST_OUTCOME_WORDS, outcome, "outcome")}.`;
  return reason === null || reason === undefined ? first : `${first} ${said(REQUEST_REASON_WORDS, reason, "reason")}.`;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const countOf = (value: unknown) => (isCount(value) ? value : 0);

/** What a request removed, left part of, pruned, trashed and did not reach; empty when it did none of those. */
function didWords(summary: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  const removed = countOf(summary.removed);
  if (removed > 0) parts.push(`Removed ${formatCount(removed)}.`);
  const partial = countOf(summary.partial);
  if (partial > 0) parts.push(`Partly removed ${formatCount(partial)}.`);
  // What removed and partly removed items freed, together: a partly removed item frees what it lost.
  const freed = countOf(summary.bytesFreed);
  if (freed > 0) parts.push(`Freed ${formatSize(freed)}.`);
  const pruned = countOf(summary.pruned);
  if (pruned > 0) parts.push(`Pruned ${formatCount(pruned)}.`);
  const trashed = countOf(summary.trashed);
  if (trashed > 0) {
    parts.push(`Moved to the Trash ${formatCount(trashed)}, holding ${formatSize(countOf(summary.bytesTrashed))}; nothing is freed until the Trash is emptied.`);
  }
  const left = countOf(summary.left);
  if (left > 0) parts.push(`Not reached ${formatCount(left)}.`);
  return parts.join(" ");
}

// ---------------------------------------------------------------------------
// run
// ---------------------------------------------------------------------------

const MAX_USAGE = "--max needs items=N, bytes=SIZE or time=DURATION, separated by commas";
/** The units a size is printed in, so a printed size reads back: MB and GB, binary as the web says them. */
const BYTE_UNITS: Readonly<Record<string, bigint>> = { mb: BigInt(SIZE_UNIT_BYTES.MB), gb: BigInt(SIZE_UNIT_BYTES.GB) };

/**
 * `digits` (a decimal, perhaps with a fraction) times `unit`, exactly, when a
 * safe integer holds it. Past a whole number it is a fraction, unless `floor`
 * drops what is left: never rounded up, so it is never more than was written.
 */
function wholeTimes(digits: string, unit: bigint, floor = false): number | "fraction" | "too_large" {
  const [whole, fraction = ""] = digits.split(".");
  const scaled = BigInt(`${whole}${fraction}`) * unit;
  const divisor = 10n ** BigInt(fraction.length);
  if (!floor && scaled % divisor !== 0n) return "fraction";
  const value = scaled / divisor;
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? "too_large" : Number(value);
}

type BoundRead = { ok: true; value: number } | { ok: false; error: string };

function readItems(text: string): BoundRead {
  const value = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(value) ? { ok: true, value } : { ok: false, error: `--max: items must be a whole number, not ${text}` };
}

/**
 * A size in the units it is printed in, MB or GB, where what is left of a
 * byte is dropped (a tenth of a GB is rarely whole bytes), or a whole number
 * of bytes with no unit, for a bound to the byte.
 */
function readBytes(text: string): BoundRead {
  const malformed = {
    ok: false as const,
    error: `--max: bytes must be a size such as 500MB or 50GB (1 GB is ${formatCount(SIZE_UNIT_BYTES.GB)} bytes), not ${text}`,
  };
  // One space before a unit, as a size is printed ("12 GB"); never two, and never one at either end.
  const match = /^(\d+(?:\.\d+)?)(?: ?([a-z]+))?$/i.exec(text);
  if (match === null) return malformed;
  const unit = (match[2] ?? "").toLowerCase();
  if (unit === "") {
    const value = wholeTimes(match[1]!, 1n);
    if (value === "fraction") return { ok: false, error: `--max: a size with no unit is a number of bytes, and must be whole, not ${text}` };
    return value === "too_large" ? malformed : { ok: true, value };
  }
  if (!Object.hasOwn(BYTE_UNITS, unit)) return malformed;
  const value = wholeTimes(match[1]!, BYTE_UNITS[unit]!, true);
  return typeof value === "number" ? { ok: true, value } : malformed;
}

function readTime(text: string): BoundRead {
  const malformed = { ok: false as const, error: `--max: time must be a duration such as 90s or 5m, not ${text}` };
  // One space before the unit allowed, as a duration is printed ("90 s").
  const match = /^(\d+(?:\.\d+)?) ?([sm])$/.exec(text);
  if (match === null) return malformed;
  const value = wholeTimes(match[1]!, match[2] === "s" ? 1_000n : 60_000n);
  if (value === "fraction") return { ok: false, error: `--max: time must come to a whole number of milliseconds, not ${text}` };
  return value === "too_large" ? malformed : { ok: true, value };
}

/**
 * `--max items=N,bytes=SIZE,time=DURATION`, its syntax only: each bound at or
 * below its default goes to `max` (a tightened bound), and each above it to
 * `raise`. Whether a raise may be taken (a person at a terminal, at most the
 * ceiling) is the runner's to decide, never this parser's. A bound that is
 * not one of the three, given twice, or not a value the bound takes is
 * refused with its reason, and nothing is clamped.
 */
export function parseMaxFlag(value: string | boolean): { ok: true; max: RunBounds; raise: RunBounds } | { ok: false; error: string } {
  if (typeof value !== "string" || value === "") return { ok: false, error: MAX_USAGE };
  const max: RunBounds = {};
  const raise: RunBounds = {};
  const seen = new Set<string>();
  for (const part of value.split(",")) {
    if (part === "") return { ok: false, error: "--max: an empty bound; separate items=N, bytes=SIZE and time=DURATION with single commas" };
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    // A count written as it is printed, "items=1,000", splits at its commas into a bound and bare digits.
    if (eq === -1 && /^\d+$/.test(part)) return { ok: false, error: `--max: ${part} is not a bound; write a number without commas, as items=1000` };
    if (key !== "items" && key !== "bytes" && key !== "time") return { ok: false, error: `--max: unknown bound ${key}; the bounds are items, bytes and time` };
    if (seen.has(key)) return { ok: false, error: `--max: ${key} is given twice` };
    seen.add(key);
    if (eq === -1) return { ok: false, error: `--max: ${key} needs a value, as ${key}=${key === "items" ? "N" : key === "bytes" ? "SIZE" : "DURATION"}` };
    const text = part.slice(eq + 1);
    const read = key === "items" ? readItems(text) : key === "bytes" ? readBytes(text) : readTime(text);
    if (!read.ok) return read;
    const field = key === "time" ? "wallMs" : key;
    const standard = field === "items" ? RECLAIM_RUN_LIMITS.itemsMax : field === "bytes" ? RECLAIM_RUN_LIMITS.bytesMax : RECLAIM_RUN_LIMITS.wallMs;
    (read.value > standard ? raise : max)[field] = read.value;
  }
  return { ok: true, max, raise };
}

/** What a request asked for and of which row: its fix, its row's label and its ref, or just its request ref. */
function describeRequest(requestRef: string, described: Readonly<Record<string, RequestDescription>>): string {
  const description = Object.hasOwn(described, requestRef) ? described[requestRef]! : null;
  const action = description?.action ?? null;
  if (description === null || action === null || !Object.hasOwn(FIX_LABELS, action)) return `Request ${requestRef}`;
  const what = description.label === null ? FIX_LABELS[action] : `${FIX_LABELS[action]}: ${description.label}`;
  return `${what}${description.resourceRef === null ? "" : ` (${description.resourceRef})`}, request ${requestRef}`;
}

/** A run that started, in words: each request, what it did, and what is left. */
export function formatRun(result: ReclaimRunResult): string {
  const lines: string[] = [];
  const count = result.requests.length;
  lines.push(`seorak reclaim run${result.dryRun ? " --dry-run" : ""}: ${count} ${count === 1 ? "request" : "requests"}`);
  if (result.dryRun) lines.push(DRY_RUN_COPY);
  if (result.dryRun && result.liveRun) lines.push(LIVE_RUN_DRY_COPY);
  if (result.bounds !== null && result.bounds.raised.length > 0) lines.push(boundsRaised(result.bounds));
  // A run that stopped before taking anything says so through its error, never as an empty queue, and a
  // run that reached its time bound first says that, with what it left queued.
  if (count === 0 && result.error === null && result.notReached === 0) lines.push("", "Nothing is queued.");
  if (count === 0 && result.notReached > 0) lines.push("", TIME_BOUND_FIRST);
  let gitRunning = false;
  let doctor = false;
  for (const summary of result.requests) {
    lines.push("", `  ${outcomeSentence(summary.outcome, summary.reason, result.dryRun)}`, `    ${describeRequest(summary.requestRef, result.described)}`);
    const did = didWords(summary as unknown as Record<string, unknown>);
    if (did !== "") lines.push(`    ${did}`);
    if (summary.wouldAct !== undefined) {
      lines.push(`    Would act on ${plural(summary.wouldAct.items, "item", "items")}, ${formatSize(summary.wouldAct.bytes)}.`);
    }
    const skips = Object.entries(summary.skipped).filter(([, skipped]) => isCount(skipped) && skipped > 0);
    if (skips.length > 0) {
      lines.push("    Left as it was:");
      for (const [reason, skipped] of skips) lines.push(`      ${said(MEMBER_SKIP_WORDS, reason, "reason")} (${formatCount(skipped)})`);
    }
    gitRunning ||= countOf(summary.skipped.git_running) > 0;
    doctor ||= countOf(summary.skipped.flagged) > 0 || countOf(summary.skipped.set_aside_failed) > 0;
  }
  if (result.notReached > 0) {
    const still = result.notReached === 1 ? STILL_QUEUED_ONE : STILL_QUEUED_MANY.replace("{count}", formatCount(result.notReached));
    // Under the time bound's line when no request was reached. After the requests, a last one that ended bounded
    // says which bound; any other was followed by the time check between requests, the only other stop.
    if (count === 0) lines.push(still);
    else if (result.requests[count - 1]!.outcome === "bounded") lines.push("", still);
    else lines.push("", TIME_BOUND_REACHED, still);
  }
  if (gitRunning) lines.push("", GIT_RUNNING_COPY);
  if (doctor) lines.push("", DOCTOR_POINTER);
  // A real run closed out a request an earlier run took, and that run may have acted on part of it first.
  if (!result.dryRun && result.requests.some((summary) => summary.outcome === "abandoned")) lines.push("", LOG_POINTER);
  if (result.remainders.length > 0) lines.push("", REMAINDERS_COPY, ...result.remainders.map((location) => `  ${location}`));
  return `${lines.join("\n")}\n`;
}

const RUN_FLAGS: FlagSpec = { switches: ["dry-run", "json"], values: { max: null } };

async function cmdRun(positionals: readonly string[], flags: Flags, deps: ReclaimCliDeps): Promise<number> {
  if (!flagsTaken("run", positionals, flags, RUN_FLAGS, deps)) return 1;
  const options: ReclaimRunOptions = { env: deps.env, dryRun: flags["dry-run"] === true };
  if (Object.hasOwn(flags, "max")) {
    const bounds = parseMaxFlag(flags.max!);
    if (!bounds.ok) {
      deps.err(`✘ ${bounds.error}\n`);
      return 1;
    }
    // Never `interactive`: the runner asks the terminal itself, and only when a raise names a bound.
    if (Object.keys(bounds.max).length > 0) options.max = bounds.max;
    if (Object.keys(bounds.raise).length > 0) options.raise = bounds.raise;
  }
  const result = await deps.runReclaim(options);
  const ran = result.refused === null && result.error === null;
  if (flags.json === true) {
    deps.out(`${JSON.stringify(result, null, 2)}\n`);
    return ran ? 0 : 1;
  }
  if (result.refused !== null) {
    // Only a live run's lock is a run in progress (rule 3): one no live run holds is said as what it is.
    const words = result.refused === "locked" && !result.liveRun ? LOCKED_NOT_LIVE : REFUSED_WORDS[result.refused];
    // A raise above its ceiling is said in --max's own units; every other reason as the runner gave it.
    const why = result.aboveCeiling !== null ? ceilingWords(result.aboveCeiling) : result.error;
    deps.err(`✘ ${words}\n${why === null ? "" : `  ${why}\n`}`);
    return 1;
  }
  deps.out(formatRun(result));
  if (result.error !== null) {
    deps.err(`✘ ${result.error}\n`);
    return 1;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

/**
 * Plan shows no capacity, so its footprint reads take none: a reader that
 * refuses leaves the reading's capacity null, and samples nothing on this
 * machine.
 */
const NO_CAPACITY: LocalCapacityReader = () => {
  throw new Error("seorak reclaim plan reads no capacity");
};

const PLAN_HEADER = "seorak reclaim plan: what can be fixed, as the footprint shows it; takes and removes nothing\n";
const LEDGER_UNREADABLE = "✘ reclaim plan: the footprint's ledger is there and cannot be read\n";
const LOCAL_RECORDS_UNREADABLE = "✘ reclaim plan: Seorak's local records cannot be read\n";
const PLAN_FLAGS: FlagSpec = {
  switches: ["json"],
  values: { project: "--project needs a project's label or its prj_ ref", kind: "--kind needs a kind" },
};

/**
 * One row as the web says it: its state, where and what it is, its size
 * ("at least" while a temp group has unmeasured entries), a group's entries,
 * its reasons, its fix and its ref. The size and the group's line are the
 * web's own functions, from @seorak/types.
 */
function planRow(row: ResourceRow): string[] {
  const where = row.project ?? (row.scope === "machine" ? "machine" : "no project");
  const lines = [`  ${STATE_WORDS[row.state]}  ${where}: ${row.label}  ${rowSize(row)}`];
  const group = groupLine(row, { count: formatCount });
  if (group !== null) lines.push(`    ${group}`);
  if (row.reasons.length > 0) lines.push(`    ${row.reasons.map((reason) => REASON_WORDS[reason]).join(". ")}`);
  lines.push(row.fix === null ? `    No fix offered (${row.resourceRef})` : `    Fix: ${fixLabel(row)} (${row.resourceRef})`);
  if (row.pending !== null) lines.push(`    Queued as ${row.pending.requestRef} at ${row.pending.queuedAt}`);
  // How its last fix request ended, in the words the web's actions cell says; a newer queued request replaces it.
  const last = row.pending === null ? readLastOutcome(row) : null;
  if (last !== null) lines.push(last === "unreadable" ? `    Last outcome: ${lastOutcomeWords(row)}` : `    Last outcome at ${last.at}: ${lastOutcomeWords(row)}`);
  return lines;
}

async function cmdPlan(positionals: readonly string[], flags: Flags, deps: ReclaimCliDeps): Promise<number> {
  if (!flagsTaken("plan", positionals, flags, PLAN_FLAGS, deps)) return 1;
  const kind = typeof flags.kind === "string" ? flags.kind : null;
  if (kind !== null && !(RESOURCE_KINDS as readonly string[]).includes(kind)) {
    deps.err(`✘ unknown kind: ${kind}. Kinds: ${RESOURCE_KINDS.join(", ")}\n`);
    return 1;
  }
  const json = flags.json === true;
  try {
    const directory = stateDirectory(deps.env);
    const footprint = queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, {}, { directory, readCapacity: NO_CAPACITY });
    if (footprint.footprint === null && footprint.availability.reason === "temporarily-unavailable") {
      deps.err(LEDGER_UNREADABLE);
      return 1;
    }
    // Before the first scan nothing is read further, so nothing is written: not measured, never nothing to reclaim.
    const observedAt = footprint.footprint?.observedAt ?? null;
    if (footprint.footprint === null || observedAt === null) {
      deps.out(json ? `${JSON.stringify({ observedAt: null, resources: [] }, null, 2)}\n` : `${PLAN_HEADER}\nNot measured yet.\n`);
      return 0;
    }

    let projectRef: string | null = null;
    if (typeof flags.project === "string") {
      const asked = flags.project;
      const known = footprint.footprint.projects;
      if (asked.startsWith("prj_")) {
        if (!known.some((project) => project.projectRef === asked)) {
          // A ref that is not one is refused by the read itself; one that names no project here is said so.
          queryLocalFootprint(LOCAL_OWNER_RESOURCE_READER, { projectRef: asked }, { directory, readCapacity: NO_CAPACITY });
          deps.err(`✘ no project has the ref ${asked}\n`);
          return 1;
        }
        projectRef = asked;
      } else {
        const matches = known.filter((project) => project.project === asked);
        if (matches.length === 0) {
          deps.err(`✘ no project is labelled ${asked}\n`);
          return 1;
        }
        if (matches.length > 1) {
          const count = matches.length === 2 ? "two" : formatCount(matches.length);
          deps.err(`✘ ${count} projects are labelled ${asked}: ${matches.map((project) => project.projectRef).join(", ")}; pass one of their refs to --project\n`);
          return 1;
        }
        projectRef = matches[0]!.projectRef;
      }
    }

    const rows: ResourceRow[] = [];
    let cursor: string | null = null;
    do {
      const page = queryLocalResources(
        LOCAL_OWNER_RESOURCE_READER,
        {
          ...(projectRef === null ? {} : { projectRef }),
          ...(kind === null ? {} : { kinds: [kind as ResourceKind] }),
          ...(cursor === null ? {} : { cursor }),
          limit: RESOURCE_READ_LIMITS.listPageMax,
        },
        { directory },
      );
      if (page.availability.reason === "temporarily-unavailable") {
        deps.err(LEDGER_UNREADABLE);
        return 1;
      }
      rows.push(...page.resources);
      cursor = page.nextCursor;
    } while (cursor !== null);

    if (json) {
      deps.out(`${JSON.stringify({ observedAt, resources: rows }, null, 2)}\n`);
      return 0;
    }
    const skipped = skippedRepositoriesNote(process.platform, directory);
    const ending = skipped === null ? "" : `\n${skipped}\n`;
    if (rows.length === 0) {
      deps.out(`${PLAN_HEADER}\n${projectRef === null && kind === null ? "The last scan found nothing." : "The last scan found nothing that matches."}\n${ending}`);
      return 0;
    }
    deps.out(`${PLAN_HEADER}${rows.map((row) => `\n${planRow(row).join("\n")}\n`).join("")}${ending}`);
    return 0;
  } catch (error) {
    if (error instanceof LocalResourceInputError || (error instanceof Error && /must be an absolute path$/.test(error.message))) {
      deps.err(`✘ reclaim plan: ${error.message}\n`);
      return 1;
    }
    // The ledger's own faults are read as unavailable above; a SQLite fault that reaches here is the local
    // history the refs are minted in, or a database beside it, and is said in words, never as a stack.
    if (error instanceof Error && (error as { code?: unknown }).code === "ERR_SQLITE_ERROR") {
      deps.err(`${LOCAL_RECORDS_UNREADABLE}  ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// log
// ---------------------------------------------------------------------------

const LOG_HEADER = "seorak reclaim log: what each run did, newest first, from the audit and every file rotated from it\n";
const LOG_FLAGS: FlagSpec = { switches: ["json"], values: {} };

type AuditEntry = Readonly<Record<string, unknown>>;

/** Add one audit line to the run that wrote it. A line that is no JSON object naming its run is left out. */
function addAuditLine(runs: Map<string, AuditEntry[]>, line: string): void {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    return;
  }
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return;
  const runId = (entry as AuditEntry).runId;
  if (typeof runId !== "string" || runId === "") return;
  const run = runs.get(runId);
  if (run === undefined) runs.set(runId, [entry as AuditEntry]);
  else run.push(entry as AuditEntry);
}

/**
 * The runs, newest first. The lines come oldest file first, and a run writes
 * only to the file it rotated in at its start, so the order a run first
 * appears in is the order runs started.
 */
const newestFirst = (runs: Map<string, AuditEntry[]>) => [...runs].reverse().map(([runId, entries]) => ({ runId, lines: entries }));

/** One item's "after" line: its outcome, where it is, what it freed or holds, and why it was left. */
function itemLine(entry: AuditEntry): string {
  const location = typeof entry.location === "string" ? entry.location : "a location the audit does not name";
  const freed = countOf(entry.bytesFreed) > 0 ? `, freed ${formatSize(countOf(entry.bytesFreed))}` : "";
  const holding = countOf(entry.bytesTrashed) > 0 ? `, holding ${formatSize(countOf(entry.bytesTrashed))}` : "";
  const why = entry.reason === null || entry.reason === undefined ? "" : ` (${said(MEMBER_SKIP_WORDS, entry.reason, "reason")})`;
  return `    ${said(MEMBER_OUTCOME_WORDS, entry.outcome, "outcome")}: ${location}${freed}${holding}${why}`;
}

const BOUND_KEYS: ReadonlySet<unknown> = new Set(["items", "bytes", "wallMs"]);

/**
 * One run's lines in words: its bounds, what it meant to drop from the
 * remainder journal, its remainders, then each request with its items.
 * `leaving` holds every location a newer run's `journal_pruned` lines named:
 * that later line is the one that took effect, so this run says only the
 * rest, each once, and adds them.
 */
function logRun(run: { runId: string; lines: AuditEntry[] }, leaving: Set<string>): string[] {
  const at = typeof run.lines[0]?.at === "string" ? run.lines[0].at : "an unknown time";
  const lines = [`Run ${run.runId} at ${at}`];
  const items = new Map<string, AuditEntry[]>();
  const itemsOf = (requestRef: unknown) => (typeof requestRef === "string" ? (items.get(requestRef) ?? []) : []);
  const dropped: string[] = [];
  for (const entry of run.lines) {
    if (entry.phase !== "journal_pruned" || !Array.isArray(entry.locations)) continue;
    for (const location of entry.locations) {
      if (typeof location === "string" && location !== "" && !dropped.includes(location) && !leaving.has(location)) dropped.push(location);
    }
  }
  for (const location of dropped) leaving.add(location);
  let droppedSaid = false;
  for (const entry of run.lines) {
    if (entry.phase === "journal_pruned") {
      // Said once, where the run's first such line stands, with every location its lines name.
      if (!droppedSaid && dropped.length > 0) lines.push(`  ${JOURNAL_PRUNED_COPY}`, ...dropped.map((location) => `    ${location}`));
      droppedSaid = true;
    } else if (entry.phase === "bounds") {
      const raised = Array.isArray(entry.raised) ? entry.raised.filter((key): key is "items" | "bytes" | "wallMs" => BOUND_KEYS.has(key)) : [];
      if (raised.length > 0 && isCount(entry.items) && isCount(entry.bytes) && isCount(entry.wallMs)) {
        lines.push(`  ${boundsRaised({ items: entry.items, bytes: entry.bytes, wallMs: entry.wallMs, raised })}`);
      }
    } else if (entry.phase === "remainders" && Array.isArray(entry.locations)) {
      lines.push(`  ${REMAINDERS_COPY}`, ...entry.locations.filter((location) => typeof location === "string").map((location) => `    ${location}`));
    } else if (entry.phase === "after" && typeof entry.requestRef === "string") {
      items.set(entry.requestRef, [...itemsOf(entry.requestRef), entry]);
    } else if (entry.phase === "request") {
      const action = typeof entry.action === "string" && Object.hasOwn(FIX_LABELS, entry.action) ? `, ${FIX_LABELS[entry.action as keyof typeof FIX_LABELS]}` : "";
      lines.push(`  Request ${String(entry.requestRef)}${action}: ${outcomeSentence(entry.outcome, entry.reason)}`);
      const did = didWords(entry);
      if (did !== "") lines.push(`    ${did}`);
      lines.push(...itemsOf(entry.requestRef).map(itemLine));
      if (typeof entry.requestRef === "string") items.delete(entry.requestRef);
    }
  }
  // Items whose request has no summary line: the run stopped during it.
  for (const [requestRef, entries] of items) {
    lines.push(`  Request ${requestRef}: no summary line; the run stopped during it`, ...entries.map(itemLine));
  }
  return lines;
}

const AUDIT_UNREADABLE = "✘ reclaim log: the audit cannot be read: it is not a regular file this user owns and only this user may write\n";
const AUDIT_UNLISTED = "✘ reclaim log: the audit cannot be read: the folder that holds it cannot be listed, so the files rotated from it cannot be found\n";

/** Whether `path` is there, by `lstat`; an error other than its absence is thrown. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function cmdLog(positionals: readonly string[], flags: Flags, deps: ReclaimCliDeps): Promise<number> {
  if (!flagsTaken("log", positionals, flags, LOG_FLAGS, deps)) return 1;
  let directory: string;
  try {
    directory = stateDirectory(deps.env);
  } catch (error) {
    deps.err(`✘ reclaim log: ${(error as Error).message}\n`);
    return 1;
  }
  const json = flags.json === true;
  const folder = actionsDirectory(directory);
  const path = actionAuditPath(directory);
  let unreadableFiles = 0;
  const runs = new Map<string, AuditEntry[]>();
  try {
    if (!present(folder)) {
      deps.out(json ? `${JSON.stringify({ runs: [], unreadableFiles }, null, 2)}\n` : `${LOG_HEADER}\nNo run has been recorded yet.\n`);
      return 0;
    }
    // The file runs write to now must pass the checks every reader makes, or nothing is said: the runner keeps it so.
    if (present(path) && readAuditFileTail(path, deps.uid, 0) === null) {
      deps.err(AUDIT_UNREADABLE);
      return 1;
    }
    // A folder that cannot be listed hides every rotated file: refused, never the current file's runs alone.
    // forEachAuditLine refuses it too; a real folder is told apart from a link or a file in its place for the words.
    const rotatedFiles = readRotatedAudits(folder);
    if (!forEachAuditLine(directory, deps.uid, (line) => addAuditLine(runs, line)) || rotatedFiles === null) {
      deps.err(rotatedFiles === null && lstatSync(folder).isDirectory() ? AUDIT_UNLISTED : AUDIT_UNREADABLE);
      return 1;
    }
    // A rotated file that fails them gives the stream nothing; it is counted, so its runs are never silently missing.
    for (const rotated of rotatedFiles) {
      if (readAuditFileTail(rotated.path, deps.uid, 0) === null) unreadableFiles += 1;
    }
  } catch (error) {
    deps.err(`✘ reclaim log: the audit cannot be read: ${(error as Error).message}\n`);
    return 1;
  }
  const ordered = newestFirst(runs);
  if (json) {
    deps.out(`${JSON.stringify({ runs: ordered, unreadableFiles }, null, 2)}\n`);
    return 0;
  }
  const leaving = new Set<string>();
  const body = ordered.map((run) => `\n${logRun(run, leaving).join("\n")}\n`).join("");
  const unread =
    unreadableFiles === 0 ? "" : `\n${unreadableFiles === 1 ? UNREADABLE_AUDIT_ONE : UNREADABLE_AUDIT_MANY.replace("{count}", formatCount(unreadableFiles))}\n`;
  // With no run to show, the runs may be in the files it could not read: then it never says none was recorded.
  const none = ordered.length > 0 ? "" : unreadableFiles > 0 ? "\nNo run can be shown.\n" : "\nNo run has been recorded yet.\n";
  deps.out(`${LOG_HEADER}${body}${none}${unread}`);
  return 0;
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

/**
 * The folders the runner would set items aside in, from the same sources it
 * reads: the temp root (the root a run is given when none is configured), the
 * registered checkouts, and the catalog's cache and agent data parents under
 * HOME.
 */
function doctorInput(env: Readonly<Record<string, string | undefined>>) {
  const home = env.HOME ?? homedir();
  if (!isAbsolute(home)) throw new Error("HOME must be an absolute path");
  let tempRoot: string;
  try {
    tempRoot = defaultTempRoot(env);
  } catch {
    // A temp root that does not resolve is read where it is named, and said absent if nothing is there.
    tempRoot = resolve(env.TMPDIR ?? tmpdir());
  }
  return {
    configuredRoots: [normalize(tempRoot)],
    registeredCheckouts: registeredCheckoutTops(loadRegistry(stateDirectory(env))),
    platform: process.platform === "linux" ? ("linux" as const) : ("darwin" as const),
    home: normalize(resolve(home)),
  };
}

async function cmdDoctor(positionals: readonly string[], flags: Flags, deps: ReclaimCliDeps): Promise<number> {
  if (!flagsTaken("doctor", positionals, flags, { switches: ["json"], values: {} }, deps)) return 1;
  let folders;
  try {
    folders = doctorFolders(doctorInput(deps.env));
  } catch (error) {
    deps.err(`✘ reclaim doctor: ${(error as Error).message}\n`);
    return 1;
  }
  const report = await readDoctor(folders, deps.readers ?? defaultDoctorReaders());
  deps.out(flags.json === true ? `${JSON.stringify(doctorJson(report), null, 2)}\n` : formatDoctor(report));
  return doctorExitCode(report);
}

// ---------------------------------------------------------------------------
// Queueing verbs: clean, trash, remove-worktree, clear-lock (U7d)
// ---------------------------------------------------------------------------

const QUEUE_FLAGS: FlagSpec = { switches: [], values: { ack: null } };
const CONFIRMED_ANSWERS: ReadonlySet<string> = new Set(["y", "Y", "yes", "YES"]);

function parseAckFlag(value: string | boolean): { ok: true; reasons: ResourceNeedsReviewReason[] } | { ok: false; error: string } {
  if (typeof value !== "string" || value === "") {
    return { ok: false, error: "--ack needs one or more comma-separated needs-review reason codes" };
  }
  const reasons: ResourceNeedsReviewReason[] = [];
  const seen = new Set<string>();
  for (const part of value.split(",")) {
    if (part === "") {
      return { ok: false, error: "--ack has an empty reason; separate reason codes with single commas" };
    }
    if (!isResourceNeedsReviewReason(part)) {
      return { ok: false, error: `--ack: ${part} is not a needs-review reason` };
    }
    if (seen.has(part)) {
      return { ok: false, error: `--ack: ${part} is given twice` };
    }
    seen.add(part);
    reasons.push(part);
  }
  return { ok: true, reasons };
}

/** Observed agent session markers (ADR 011, U7d Q3): CLAUDECODE/AI_AGENT any set value, GEMINI_CLI=1 only. */
function agentSessionMarker(env: Readonly<Record<string, string | undefined>>): string | null {
  if (env.CLAUDECODE !== undefined) return "CLAUDECODE";
  if (env.AI_AGENT !== undefined) return "AI_AGENT";
  if (env.GEMINI_CLI === "1") return "GEMINI_CLI";
  return null;
}

function sameReasons(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((reason) => right.includes(reason));
}

function verbForFix(fix: ResourceFixAction): ReclaimQueueVerb | null {
  for (const [verb, action] of Object.entries(VERB_ACTIONS) as Array<[ReclaimQueueVerb, ResourceFixAction]>) {
    if (action === fix) return verb;
  }
  return null;
}

/** Bounded character cap for one confirmation line; valid answers are at most 3 ASCII chars. */
const MAX_ANSWER_CHARS = 64;

/** Read one confirmation line from `stdin` without trimming spaces, bounded in memory; null on immediate EOF or error. */
export function readAnswerLine(stdin: NodeJS.ReadableStream): Promise<string | null> {
  if ((stdin as { readableEnded?: boolean }).readableEnded === true) return Promise.resolve(null);
  return new Promise((resolve) => {
    let buffer = "";
    let seenAny = false;
    let overflow = false;
    let settled = false;
    const finish = (answer: string | null) => {
      if (settled) return;
      settled = true;
      stdin.off("data", onData);
      stdin.off("end", onEnd);
      stdin.off("close", onEnd);
      stdin.off("error", onError);
      stdin.pause?.();
      resolve(answer);
    };
    const onData = (chunk: string | Buffer) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (text.length === 0) return;
      seenAny = true;
      const newline = text.indexOf("\n");
      if (newline !== -1) {
        if (overflow) {
          finish("");
          return;
        }
        const beforeNewline = text.slice(0, newline);
        if (buffer.length + beforeNewline.length > MAX_ANSWER_CHARS) {
          buffer = "";
          overflow = true;
          finish("");
          return;
        }
        const line = buffer + beforeNewline;
        finish(line.endsWith("\r") ? line.slice(0, -1) : line);
        return;
      }
      if (overflow) return;
      if (buffer.length + text.length > MAX_ANSWER_CHARS) {
        buffer = "";
        overflow = true;
        return;
      }
      buffer += text;
    };
    const onEnd = () => {
      if (!seenAny) finish(null);
      else if (overflow) finish("");
      else finish(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
    };
    const onError = () => finish(null);
    stdin.on("data", onData);
    stdin.on("end", onEnd);
    stdin.on("close", onEnd);
    stdin.on("error", onError);
    stdin.resume?.();
  });
}

type RowLookup = { kind: "found"; row: ResourceRow } | { kind: "missing" } | { kind: "unavailable" };

function findResourceRow(directory: string, resourceRef: string, now: Date): RowLookup {
  let cursor: string | null = null;
  do {
    const page = queryLocalResources(
      LOCAL_OWNER_RESOURCE_READER,
      {
        ...(cursor === null ? {} : { cursor }),
        limit: RESOURCE_READ_LIMITS.listPageMax,
      },
      { directory, now },
    );
    if (page.availability.state === "unavailable") return { kind: "unavailable" };
    const found = page.resources.find((row) => row.resourceRef === resourceRef);
    if (found !== undefined) return { kind: "found", row: found };
    cursor = page.nextCursor;
  } while (cursor !== null);
  return { kind: "missing" };
}

async function cmdQueue(
  verb: ReclaimQueueVerb,
  positionals: readonly string[],
  flags: Flags,
  deps: ReclaimCliDeps,
): Promise<number> {
  // 1. Flags and arguments: checked before touching the terminal or state.
  if (!flagsTaken(verb, [], flags, QUEUE_FLAGS, deps)) return 1;
  let acknowledged: ResourceNeedsReviewReason[] = [];
  if (Object.hasOwn(flags, "ack")) {
    const parsed = parseAckFlag(flags.ack!);
    if (!parsed.ok) {
      deps.err(`✘ ${parsed.error}\n`);
      return 1;
    }
    acknowledged = parsed.reasons;
  }
  if (positionals.length === 0) {
    deps.err(`✘ reclaim ${verb} needs one resource ref (rsc_...)\n`);
    return 1;
  }
  if (positionals.length > 1) {
    deps.err(`✘ unexpected reclaim ${verb} argument: ${positionals[1]}\n`);
    return 1;
  }
  const resourceRef = positionals[0]!;
  if (!RESOURCE_REF_PATTERN.test(resourceRef)) {
    deps.err(`✘ reclaim ${verb}: ${resourceRef} is not a resource ref\n`);
    return 1;
  }

  // LaunchAgent daemon refusal: never queue from inside the collector's background service.
  if (deps.env.XPC_SERVICE_NAME === LAUNCHD_LABEL) {
    deps.err(`✘ ${REFUSED_WORDS.daemon}\n`);
    return 1;
  }

  // 2. Terminal: both stdin and stdout must be TTYs; stdin is never read on failure.
  const streams = deps.streams ?? { stdin: process.stdin, stdout: process.stdout };
  if (streams.stdin.isTTY !== true || streams.stdout.isTTY !== true) {
    deps.err(`✘ ${NOT_A_TERMINAL}\n`);
    return 1;
  }

  // 3. Agent session markers: refuse even when an agent wraps a command in a pseudo-terminal.
  const marker = agentSessionMarker(deps.env);
  if (marker !== null) {
    deps.err(`✘ ${AGENT_SESSION.replace("{marker}", marker)}\n`);
    return 1;
  }

  // 4. Actions turned off in this shell's environment.
  if (deps.env.SEORAK_ACTIONS === "0") {
    deps.err(`✘ ${REFUSED_WORDS.disabled}\n`);
    return 1;
  }

  // 5. Fresh row read through the plane's own query path and shared rowOffer rule.
  let directory: string;
  try {
    directory = stateDirectory(deps.env);
  } catch (error) {
    deps.err(`✘ reclaim ${verb}: ${(error as Error).message}\n`);
    return 1;
  }
  const now = deps.now ?? (() => new Date());
  // Probe the ledger read-only before queryLocalResources so an absent or unreadable ledger never creates SEORAK_DIR or repo-salt.
  const store = openResourceStoreReadOnly(directory);
  if (store === null) {
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
    return 1;
  }
  store.close();
  let lookup: RowLookup;
  try {
    lookup = findResourceRow(directory, resourceRef, now());
  } catch (error) {
    const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (error instanceof LocalResourceInputError || code === "ERR_SQLITE_ERROR") {
      deps.err(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
      return 1;
    }
    if (code === "EACCES" || code === "EPERM") {
      deps.err(`✘ ${QUEUE_REFUSED_WORDS.inbox_unavailable}\n`);
      return 1;
    }
    throw error;
  }
  if (lookup.kind === "unavailable") {
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.ledger_unavailable}\n`);
    return 1;
  }
  if (lookup.kind === "missing") {
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.unknown_ref}\n`);
    return 1;
  }
  const row = lookup.row;
  if (row.pending !== null) {
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.already_pending}\n  Queued as ${row.pending.requestRef} at ${row.pending.queuedAt}.\n`);
    return 1;
  }
  const action = VERB_ACTIONS[verb];
  const offer = rowOffer(row);
  if (offer.disabled || offer.fix !== action) {
    const offeredLabel = !offer.disabled && offer.fix !== null ? fixLabel({ tool: row.tool, fix: offer.fix, fixVia: row.fixVia }) : null;
    const offeredVerb = !offer.disabled && offer.fix !== null ? verbForFix(offer.fix) : null;
    const hint =
      offeredLabel === null
        ? ""
        : offeredVerb === null
          ? ` It offers ${offeredLabel}.`
          : ` It offers ${offeredLabel} (seorak reclaim ${offeredVerb}).`;
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.not_offered}${hint}\n`);
    return 1;
  }

  // 6. Exact-set --ack check before prompting.
  const owed = offer.reviewReasons;
  if (!sameReasons(acknowledged, owed)) {
    if (owed.length === 0) {
      deps.err(`✘ ${ACK_NOT_NEEDED}\n`);
      return 1;
    }
    const detail = owed.map((reason) => `\n  ${REASON_WORDS[reason]} (--ack ${reason})`).join("");
    deps.err(`✘ ${QUEUE_REFUSED_WORDS.unacknowledged}${detail}\n`);
    return 1;
  }

  // 7. Confirm every verb (safe rows included), showing the row through the shared planRow helper.
  const label = fixLabel(row)!;
  const lines: string[] = [...planRow(row)];
  const toolPrune = row.fix === "clean" && row.fixVia === "tool_prune";
  if (row.state === "needs_review") {
    lines.push("");
    lines.push(toolPrune ? FIX_VIA_EFFECT.tool_prune : ACTION_EFFECT[action]);
    lines.push(CONFIRM_WORDS[action]);
    lines.push(`You acknowledged: ${owed.map((reason) => REASON_WORDS[reason]).join("; ")}.`);
  } else if (toolPrune) {
    lines.push("");
    lines.push(FIX_VIA_EFFECT.tool_prune);
  }
  deps.out(`${lines.join("\n")}\n\nQueue ${label} for ${row.label}? [y/N] `);
  const answer = await readAnswerLine(streams.stdin);
  if (answer === null || !CONFIRMED_ANSWERS.has(answer)) {
    deps.out(`${answer === null ? "\n" : ""}${NOT_QUEUED}\n`);
    return 1;
  }

  // 8. Queue with source "terminal" and the served fingerprint shown before the prompt.
  const queueFn = deps.queue ?? queueResourceActionRequest;
  try {
    const queued = queueFn(
      {
        action,
        resourceRef: row.resourceRef,
        fingerprint: row.fingerprint,
        acknowledged: [...owed],
      },
      {
        directory,
        env: deps.env,
        now: now(),
        source: "terminal",
      },
    );
    deps.out(`${QUEUED.replace("{requestRef}", queued.requestRef).replace("{expiresAt}", queued.expiresAt)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof ResourceActionRefused) {
      const extra =
        error.reason === "already_pending" && error.requestRef !== null
          ? `\n  Queued as ${error.requestRef}.`
          : "";
      deps.err(`✘ ${QUEUE_REFUSED_WORDS[error.reason]}${extra}\n`);
      return 1;
    }
    throw error;
  }
}

/** Runs `seorak reclaim <command>`; returns the exit code. A bare `seorak reclaim` is `plan`. */
export async function cmdReclaim(
  positionals: readonly string[],
  flags: Flags,
  deps: ReclaimCliDeps = defaultDeps(),
): Promise<number> {
  const [command, ...rest] = positionals;
  switch (command) {
    case undefined:
    case "plan":
      return cmdPlan(rest, flags, deps);
    case "clean":
    case "trash":
    case "remove-worktree":
    case "clear-lock":
      return cmdQueue(command, rest, flags, deps);
    case "run":
      return cmdRun(rest, flags, deps);
    case "log":
      return cmdLog(rest, flags, deps);
    case "doctor":
      return cmdDoctor(rest, flags, deps);
    default:
      deps.err(`✘ unknown reclaim command: ${command}. Supported: plan, clean, trash, remove-worktree, clear-lock, doctor, log, run\n`);
      return 1;
  }
}
