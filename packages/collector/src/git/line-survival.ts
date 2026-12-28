/**
 * git/line-survival.ts — on-branch LINE-survival (WS3 / OUTCOME-ATTRIBUTION):
 * resolve a LIVE ref that CONTAINS the session's work, then blame each attributed
 * file against the commit it was attributed to.
 *
 * PRIVACY: `git blame` is the densest content surface in the collector (line text, author,
 * email, commit message, path). All of it is consumed here and
 * DISCARDED; callers receive counts plus a closed-enum fate. Every value that reaches
 * an event is magnitude- or enum-checked again at emit time (emit.ts).
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { LineSurvivalFate } from "@seorak/types";
import { NoAnswer } from "../answer-limit.ts";
import { addedLines } from "./folders.ts";
import { exitStatusOf, git } from "./runner.ts";

/** Whether a failed git command in `cwd` is an answer all the same: there is no repository in
 *  that folder, so nothing is in it. */
function holdsNoRepository(cwd: string): boolean {
  try {
    lstatSync(join(cwd, ".git"));
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Whether git has `object`, in a repository in which `tip` is a commit. Null when git could
 * not be consulted, and "unread" when it could and does not say it of this one, as of a file that
 * a partial clone has not fetched.
 *
 * A git that has broken gives an exit code as well, and a wrong "no" would be stored for
 * good. So a "no" counts once git has found what is certainly there, and says it again, in
 * words: a git that refuses to read a folder ends with the code of one that has no such file.
 */
async function objectExists(
  cwd: string,
  object: string,
  tip: string,
  stop: AbortSignal,
): Promise<boolean | "unread" | null> {
  for (const last of [false, true]) {
    const status = await exitStatusOf((onExit) =>
      git(cwd, ["cat-file", "-e", object], { stop, onExit }),
    );
    if (status === null) return null;
    if (status === 0) return true;
    if (last && status === 1) return "unread"; // its name is known
    if (last) break;
    const found = await exitStatusOf((onExit) =>
      git(cwd, ["cat-file", "-e", `${tip}^{tree}`], { stop, onExit }),
    );
    if (found !== 0) return holdsNoRepository(cwd) ? false : null;
  }
  if (object.includes("\n")) return false; // git reads it as two
  const answer = await git(cwd, ["cat-file", "--batch"], { stop, input: `${object}\n` });
  return answer === null ? "unread" : answer !== `${object} missing`;
}

/** Hard ceiling on touched files a single sweep will blame — bounds the per-tick
 *  cost (R10); a session over the cap resolves to `unknown` (excluded), never a
 *  biased partial count. */
const LINE_SURVIVAL_FILE_CAP = 100;

/** How long git may take to blame one file. It goes through the file's history and looks for
 *  each line elsewhere, so a file of some ten thousand lines takes it seconds. */
const BLAME_TIMEOUT_MS = 30_000;

/** Hard ceiling on commits probed when hunting for a live ref that contains the
 *  session's work (HEAD-TO-HEAD ADR-H0) — bounds the per-sweep git cost when a
 *  session landed a long series. rev-list yields newest-first, and ANY one of the
 *  session's commits being on a live ref proves the work is there, so the newest
 *  few are a sufficient probe. */
const SURVIVAL_REF_PROBE_CAP = 5;

interface SurvivalRef {
  ref: string;
  tip: string;
}

/**
 * Every local and then every remote-tracking branch with its tip, and what origin/HEAD stands
 * for, which is not a branch of its own. With `containing`, only those that have that commit.
 * Null when git could not be consulted: one that has nothing to list says so by exiting 0.
 */
async function branches(
  cwd: string,
  stop: AbortSignal,
  containing?: string,
): Promise<{ refs: SurvivalRef[]; originHead: string | null } | null> {
  const out = await git(cwd, [
    "branch",
    "-a",
    ...(containing === undefined ? [] : ["--contains", containing]),
    "--format=%(refname) %(objectname) %(symref)",
  ], { stop });
  if (out === null) return null;
  const refs: SurvivalRef[] = [];
  let originHead: string | null = null;
  for (const line of out.split("\n")) {
    const [ref = "", tip = "", target = ""] = line.split(" ");
    if (ref === "refs/remotes/origin/HEAD") originHead = target;
    if (/^refs\/(?:heads|remotes)\//.test(ref) && target === "") refs.push({ ref, tip });
  }
  const local = ({ ref }: SurvivalRef): boolean => ref.startsWith("refs/heads/");
  return { refs: [...refs.filter(local), ...refs.filter((each) => !local(each))], originHead };
}

/**
 * resolveSurvivalRef(cwd, branch, shas) — the LIVE ref to measure line-survival
 * against (HEAD-TO-HEAD ADR-H0, superseding OUTCOME-ATTRIBUTION ADR-OA1b).
 *
 * Survival asks "does this work still EXIST?" — a property of the repo, not of a
 * branch name we happened to write down at session start. A branch deleted after
 * its merge is the NORMAL end state of healthy work: the commits live on in
 * whatever it merged into. Measuring against the remembered branch name therefore
 * reported `unknown` for work that plainly survived — MEASURED on this machine
 * 2026-07-12: 12 of 23 pending records, and 61 sessions / 113,950 authored lines /
 * 407 landed commits across the historical log. So a gone branch is a LOOKUP STEP
 * here, never a fate.
 *
 * Precedence — the first LIVE ref that CONTAINS any of the session's commits wins:
 *   1. the recorded session branch (identical behaviour when it still exists)
 *   2. the repo's default branch (origin/HEAD's target, else main, else master)
 *   3. any other containing ref — local branches before remote-tracking
 *
 * Returns:
 *   - SurvivalRef    the ref + its current tip, guaranteed to contain the work
 *   - "unreachable"  NO live ref contains it (the genuine rewrite family: squash,
 *                    rebase, reset). Excluded from the rate, never graded as death.
 *   - null           git could not be consulted (TRANSIENT → the caller retries)
 *
 * A detached-HEAD start (branch === null) is no longer fatal: its commits are found
 * via steps 2-3 like any others.
 *
 * It takes some 30 git commands at most, and awaits each. Once `signal` is aborted the answer is
 * null.
 */
async function resolveSurvivalRef(
  cwd: string,
  branch: string | null,
  shas: string[],
  signal: AbortSignal,
): Promise<SurvivalRef | "unreachable" | null> {
  const probes = shas.slice(0, SURVIVAL_REF_PROBE_CAP);
  if (probes.length === 0) return "unreachable";
  if (probes.some((sha) => !/^[0-9a-f]{7,64}$/.test(sha))) return null;

  const all = await branches(cwd, signal);
  if (all === null) return holdsNoRepository(cwd) ? "unreachable" : null;
  const fallback =
    all.originHead?.replace("refs/remotes/origin/", "refs/heads/") ??
    ["refs/heads/main", "refs/heads/master"].find((name) =>
      all.refs.some(({ ref }) => ref === name),
    );

  // Steps 1 + 2: the named candidates, in precedence order. Only a "yes" counts here,
  // which is one command for work that is where it should be.
  const named = [...new Set([branch === null ? undefined : `refs/heads/${branch}`, fallback])]
    .flatMap((ref) => all.refs.find((each) => each.ref === ref) ?? []);
  // After no answer, or a commit that git does not find, a "yes" for the next one is not enough.
  let isSure = true;
  for (const { ref, tip } of named) {
    for (const sha of probes) {
      if (!isSure) break;
      const status = await exitStatusOf((onExit) =>
        git(cwd, ["merge-base", "--is-ancestor", sha, tip], { stop: signal, onExit }),
      );
      if (status === 0) return { ref, tip };
      isSure = status === 1;
    }
  }

  // Step 3: any other ref that contains the work. The named ones are asked about again,
  // because a "no" above may have been a git that failed.
  const containing: SurvivalRef[] = [];
  for (const sha of probes) {
    if (signal.aborted) return null;
    const anyTip = all.refs[0]?.tip;
    if (anyTip === undefined) continue; // no branch is left to contain anything
    // Git refuses to look for a commit that is no longer there.
    const exists = await objectExists(cwd, `${sha}^{commit}`, anyTip, signal);
    if (exists === null || exists === "unread") return null;
    if (!exists) continue;
    const found = await branches(cwd, signal, sha);
    if (found === null) return null;
    containing.push(...found.refs);
  }
  return (
    named.find(({ ref }) => containing.some((each) => each.ref === ref)) ??
    containing[0] ??
    "unreachable"
  );
}

export interface LineSurvivalResult {
  fate: LineSurvivalFate;
  /** Authored lines still surviving on-branch (0 for unreachable/unknown). */
  linesSurviving: number;
  /** Attributed files absent at the ref. Their lines count 0 surviving — right for a
   *  deletion, an UNDER-count for a move. Surfaced so the bias is visible. */
  filesGoneFromTip: number;
}

export interface AttributedBlame {
  linesSurviving: number;
  filesGoneFromTip: number;
}

/** A line of a file, and the commit it blames to. LOCAL ONLY. */
interface BlamedLine {
  sha: string;
  text: string;
}

/**
 * The lines of `file` at `ref` with the commit each blames to, by as many digits as are unique in the
 * repository. Null when git could not say it.
 *
 * The plain output is asked for first. `--line-porcelain` repeats a dozen headers for every
 * line, which is over the reader's 16 MB for a file of about 50,000 lines, takes longer, and
 * is needed only where `blame.blankBoundary` leaves out the first commit's name.
 */
async function blameLines(
  cwd: string,
  ref: string,
  file: string,
  stop: AbortSignal,
): Promise<BlamedLine[] | null> {
  const plain = await git(
    cwd,
    ["blame", "--no-textconv", "-M", "-C", "-w", ref, "--", file],
    { stop, limitMs: BLAME_TIMEOUT_MS },
  );
  if (plain === null) return null;
  const lines: BlamedLine[] = [];
  for (const line of plain.split("\n")) {
    const sha = /^[\^?*]*([0-9a-f]{4,64}) /.exec(line)?.[1];
    if (sha === undefined && line !== "") return await blameLinesInFull(cwd, ref, file, stop);
    if (sha === undefined) continue;
    const number = ` ${lines.length + 1}) `;
    const at = line.indexOf(number);
    lines.push({ sha, text: at < 0 ? "" : line.slice(at + number.length) });
  }
  return lines;
}

async function blameLinesInFull(
  cwd: string,
  ref: string,
  file: string,
  stop: AbortSignal,
): Promise<BlamedLine[] | null> {
  const out = await git(
    cwd,
    ["blame", "--no-textconv", "--line-porcelain", "-M", "-C", "-w", ref, "--", file],
    { stop, limitMs: BLAME_TIMEOUT_MS },
  );
  if (out === null) return null;
  const lines: BlamedLine[] = [];
  for (const line of out.split("\n")) {
    const sha = /^([0-9a-f]{40}|[0-9a-f]{64}) /.exec(line)?.[1];
    if (sha !== undefined) lines.push({ sha, text: "" });
    else if (line.startsWith("\t") && lines.length > 0) lines.at(-1)!.text = line.slice(1);
  }
  return lines;
}

/** A file of which a commit counts only some lines, by its sha and path: how many, and which
 *  other commits count the rest. */
type PartlyCredited = Map<string, { added: number; left: { sha: string; path: string }[] }>;

const partKey = (sha: string, path: string): string => `${sha} ${path}`;

/**
 * blameAttributedLines(cwd, ref, byFile, signal): count how many lines at `ref` still blame to
 * the commit that this session was credited with FOR THAT FILE.
 *
 * The per-file sha set is the point, and it is what the old global-set blame got wrong.
 * A session credited with `(C1, a.ts)` and `(C2, b.ts)` must NOT get credit for a line in
 * `a.ts` that blames to `C2` — `C2` touched `a.ts` too, but that file was attributed to
 * someone else, or to nobody. Blaming against one flat set of the session's shas would
 * count it anyway, quietly inflating survival for exactly the multi-agent commits Tier 2
 * exists to measure.
 *
 * `git blame -M -C -w`: `-M -C` follow moves/copies so a refactor is not
 * a false death, `-w` so a whitespace-only reformat is not either. A path ABSENT at `ref`
 * contributes 0 and increments `filesGoneFromTip` (its lines really are gone from that
 * path) — distinguished from a transient git failure (→ null, caller retries) by an
 * existence pre-check, so a deleted file never wedges an entry pending forever.
 *
 * The blame of a file can take seconds, so it is awaited, and the event loop goes on
 * meanwhile. `ref` has to be a commit sha, not a branch: a branch can move there, and the
 * files would be read from two different commits. Once `signal` is aborted the blame that
 * runs is ended and the answer is null, because a count over some of the files is no answer.
 * It is "unanswered" when git does not say whether there is a file, or finds it and does not
 * blame it, as one that takes too long.
 *
 * Of a file in `parts` the lines that other commits count are left out, by their text, and no
 * more survive than it is credited with: git may have cleaned up those commits.
 *
 * COUNTS only; the blame output (line text, author, email, commit message, path) is
 * consumed here and DISCARDED.
 */
export async function blameAttributedLines(
  cwd: string,
  ref: string,
  byFile: Map<string, Set<string>>,
  signal: AbortSignal = new AbortController().signal,
  parts: PartlyCredited = new Map(),
): Promise<AttributedBlame | "unanswered" | null> {
  let linesSurviving = 0;
  let filesGoneFromTip = 0;

  for (const [file, shas] of byFile) {
    await nextTurn();
    if (signal.aborted) return null;
    const present = await objectExists(cwd, `${ref}:${file}`, ref, signal);
    if (present === null) return null; // git could not run → transient
    if (present === "unread") return "unanswered";
    if (!present) {
      filesGoneFromTip += 1; // path absent at the tip → its lines are gone
      continue;
    }
    const blamed = await blameLines(cwd, ref, file, signal);
    if (blamed === null) return signal.aborted ? null : "unanswered";
    const known = new Map<string, string | undefined>();
    const surviving = new Map<string, string[]>();
    for (const { sha, text } of blamed) {
      if (!known.has(sha)) known.set(sha, [...shas].find((each) => each.startsWith(sha)));
      const credited = known.get(sha);
      if (credited === undefined) continue;
      const texts = surviving.get(credited);
      if (texts === undefined) surviving.set(credited, [text]);
      else texts.push(text);
    }
    for (const [sha, texts] of surviving) {
      const part = parts.get(partKey(sha, file));
      if (part === undefined) {
        linesSurviving += texts.length;
        continue;
      }
      const theirs = new Set<string>();
      for (const each of part.left) {
        await nextTurn();
        try {
          for (const line of (await addedLines(cwd, each.sha, each.path, signal)) ?? []) theirs.add(line);
        } catch (error) {
          if (!(error instanceof NoAnswer)) throw error;
          return signal.aborted ? null : "unanswered";
        }
      }
      const own = texts.filter((text) => !theirs.has(`+${text}`)).length;
      linesSurviving += Math.min(own, part.added);
    }
  }
  return { linesSurviving, filesGoneFromTip };
}

/**
 * captureAttributedSurvival(cwd, branch, byFile, linesAuthored, signal): the Tier 2 sweep's
 * classification: resolve a LIVE ref that CONTAINS the work (ADR-H0), then blame each
 * attributed file against the commit it was attributed to.
 *
 * Returns `null` on a TRANSIENT git failure and when `signal` is aborted before every file
 * is read (caller leaves the entry pending and retries), never a guessed value, and
 * "unanswered" when git does not blame one of the files (the caller retries a few times). The three
 * determinable fates stay exactly as they were: `unreachable` when no live ref holds the
 * work (excluded, never graded as death), `overwritten` when the lines existed and none
 * survive, `retained` otherwise.
 */
export async function captureAttributedSurvival(
  cwd: string,
  branch: string | null,
  byFile: Map<string, Set<string>>,
  linesAuthored: number,
  signal: AbortSignal = new AbortController().signal,
  parts?: PartlyCredited,
): Promise<LineSurvivalResult | "unanswered" | null> {
  const shas = new Set<string>();
  for (const set of byFile.values()) for (const sha of set) shas.add(sha);
  if (shas.size === 0 || !canBeJudged(byFile, linesAuthored)) return UNKNOWN;

  const resolved = await resolveSurvivalRef(cwd, branch, [...shas], signal);
  if (resolved === null) return null; // transient → retry
  if (resolved === "unreachable") {
    // The rewrite family (squash / rebase / reset). The lines may well live on under a
    // NEW sha, but we cannot trace them, so they are EXCLUDED — never credited, and
    // never graded as death.
    return UNREACHABLE;
  }
  return await survivalAt(cwd, resolved.tip, byFile, linesAuthored, signal, parts);
}

const UNKNOWN: LineSurvivalResult = { fate: "unknown", linesSurviving: 0, filesGoneFromTip: 0 };
const UNREACHABLE: LineSurvivalResult = { ...UNKNOWN, fate: "unreachable" };

function canBeJudged(byFile: Map<string, Set<string>>, linesAuthored: number): boolean {
  if (byFile.size === 0 || byFile.size > LINE_SURVIVAL_FILE_CAP) return false;
  // Without lines there is nothing whose persistence can be judged. Excluded as `unknown` rather
  // than mislabeled `overwritten` (which means authored lines EXISTED and were backed out).
  return linesAuthored > 0;
}

/** What is left at the commit `tip` of lines that were credited to commits it has. */
async function survivalAt(
  cwd: string,
  tip: string,
  byFile: Map<string, Set<string>>,
  linesAuthored: number,
  signal: AbortSignal,
  parts?: PartlyCredited,
): Promise<LineSurvivalResult | "unanswered" | null> {
  const blamed = await blameAttributedLines(cwd, tip, byFile, signal, parts);
  if (blamed === null || blamed === "unanswered") return blamed;
  const linesSurviving = Math.max(0, Math.min(blamed.linesSurviving, linesAuthored));
  return {
    fate: linesSurviving > 0 ? "retained" : "overwritten",
    linesSurviving,
    filesGoneFromTip: blamed.filesGoneFromTip,
  };
}

/** A commit and what a session is credited with in it. */
export interface CreditedCommitFiles {
  sha: string;
  files: { path: string; added: number; left?: { sha: string; path: string }[] }[];
}

/** Of how many commits that the branch of the others does not have it asks which one does. */
const ELSEWHERE_ASKED = 20;

/**
 * captureSurvivalByBranch(cwd, branch, commits, signal): what is left of the work of a session
 * in one folder, each commit on a branch that has it. A commit can be moved to another branch
 * or be written again after it was credited, and the branch with the others does not have it.
 *
 * Returns the commits in groups, one for each branch and one, `unreachable`, for those that no
 * branch has. Null as with `captureAttributedSurvival`, which grades a single commit, and a
 * group is "unanswered" as there. The limit of files holds for all of them together, so that no
 * part passes for the whole.
 *
 * The split takes one git command for each commit, and some seven more for one that is
 * elsewhere, or one more if the branch of the last such has it too. The newest are asked about
 * first, and what is over the limit then is left out with those that no branch has.
 */
export async function captureSurvivalByBranch<T extends CreditedCommitFiles>(
  cwd: string,
  branch: string | null,
  commits: T[],
  signal: AbortSignal = new AbortController().signal,
): Promise<{ commits: T[]; result: LineSurvivalResult | "unanswered" }[] | null> {
  const byFile = filesOf(commits);
  const linesAuthored = linesOf(commits);
  const parts = partsOf(commits);
  if (commits.length <= 1 || !canBeJudged(byFile, linesAuthored)) {
    const result = await captureAttributedSurvival(cwd, branch, byFile, linesAuthored, signal, parts);
    return result === null ? null : [{ commits, result }];
  }

  const shas = commits.map(({ sha }) => sha);
  const first = await resolveSurvivalRef(cwd, branch, shas, signal);
  if (first === null) return null;
  const at = new Map<string, T[]>();
  const gone: T[] = [];
  const mainTip = first === "unreachable" ? null : first.tip;
  let lastTip: string | null = null;
  let asked = 0;
  for (const commit of [...commits].reverse()) {
    let tip: string | null = null;
    for (const known of new Set([mainTip, lastTip])) {
      if (known === null || tip !== null) continue;
      const status = await exitStatusOf((onExit) =>
        git(cwd, ["merge-base", "--is-ancestor", commit.sha, known], { stop: signal, onExit }),
      );
      if (status === null) return null;
      if (status === 0) tip = known;
    }
    if (tip === null && asked < ELSEWHERE_ASKED) {
      asked += 1;
      // The recorded branch again: git may only have failed to say that it has this one.
      const found = await resolveSurvivalRef(cwd, branch, [commit.sha], signal);
      if (found === null) return null;
      if (found !== "unreachable") tip = lastTip = found.tip;
    }
    if (tip === null) gone.push(commit);
    else at.set(tip, [...(at.get(tip) ?? []), commit]);
  }

  const graded: { commits: T[]; result: LineSurvivalResult | "unanswered" }[] = [];
  for (const [tip, some] of at) {
    const result =
      linesOf(some) === 0
        ? UNKNOWN
        : await survivalAt(cwd, tip, filesOf(some), linesOf(some), signal, parts);
    if (result === null) return null;
    graded.push({ commits: some, result });
  }
  if (gone.length > 0) graded.push({ commits: gone, result: UNREACHABLE });
  return graded;
}

/** The commits credited for each file. A line counts only for the commit that its file was
 *  credited in, not for any of the session's that touched the file. */
function filesOf(commits: CreditedCommitFiles[]): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  for (const { sha, files } of commits) {
    for (const { path } of files) byFile.set(path, (byFile.get(path) ?? new Set()).add(sha));
  }
  return byFile;
}

function partsOf(commits: CreditedCommitFiles[]): PartlyCredited {
  return new Map(
    commits.flatMap(({ sha, files }) =>
      files.flatMap(({ path, added, left }) => (left === undefined ? [] : [[partKey(sha, path), { added, left }]])),
    ),
  );
}

function linesOf(commits: CreditedCommitFiles[]): number {
  return commits.reduce((sum, { files }) => files.reduce((n, file) => n + file.added, sum), 0);
}
