/**
 * commit-heirs.ts: which commits have the lines of another. An amend, a rebase or a squash puts
 * a new commit in the place of old ones, and the credit for the lines goes with them. While a
 * branch still has the old ones, the credit stays there, and no line is counted twice.
 *
 * PRIVACY: lines are compared in memory and forgotten when the sweep is over.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { type CopiedFile, type CreditedCommit, type KeptLines, NEARLY_ALL, type OldFile } from "./attribution.ts";
import type { WalkedCommit } from "./commit-walk.ts";
import { addedLines, changedFiles, type FileChange, filesOfCommit, hasObject, listCommits, type ObservedCommit } from "./git.ts";
import type { GitAnswers } from "./git-answers.ts";

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** How many days git has to look back for what is as old as `at`. */
export const daysSince = (at: number): number => Math.ceil((Date.now() - at) / MS_PER_DAY) + 1;

/** With how many commits of other branches a file is compared, the newest. */
const COPIES_COMPARED = 20;

/** A commit that adds more lines than this to a file is not compared, as it is data. */
const LINES_COMPARED = 10_000;

/** For how many files one sweep asks git to look for copies. Beyond that, after hundreds of
 *  commits on dozens of branches at once, the lines of a branch that was squashed and kept can
 *  count twice. */
const COPIES_READ = 500;

/** How many files of an amend are compared with those before it. What an agent edited in the
 *  others is nobody's, unless the credit for them says more. */
const KEPT_COMPARED = 8;

/** How many pairs of a file and an old name an amend is searched for renames with. One that git
 *  says is a rename without a change does not count. */
const RENAMES_COMPARED = 100;

const isUnchanged = ({ added, deleted }: FileChange): boolean => added + deleted === 0;

const common = (some: Set<string>, others: Set<string>): Set<string> =>
  new Set([...some].filter((line) => others.has(line)));

/** Which commits have the lines of those that no branch has any more. */
export class Heirs {
  /** File to the commits that are gone and added to it, the oldest first. */
  #gone = new Map<string, { sha: string; at: number; ofNobody?: boolean }[]>();
  /** The gone commits of which also the files of nobody are known. */
  readonly #isWhole = new Set<string>();
  #lines = new Map<string, Set<string>>();
  /** How many lines of a file are in it more than once. */
  readonly #repeated = new Map<string, number>();
  /** File to the names it had before. */
  #before = new Map<string, Set<string>>();
  /** File to the names it got since. */
  #after = new Map<string, Set<string>>();
  #copiesLeft = COPIES_READ;
  /** Whether an amend renamed more files than were looked at, so that some lost their credit. */
  isCut = false;
  /** File to the commits of a branch that added to it. */
  #there = new Map<string, Map<string, number>>();
  /** Tip to the commits it has, as far back as those here go. */
  #had = new Map<string, Set<string>>();
  #changed = new Map<string, Map<string, FileChange> | null>();
  #oldest = Date.now();
  /** Commit to its files of which others count some lines, and those others. */
  readonly #left = new Map<string, Record<string, string[]>>();

  /** The author time and the files with lines of what is on a branch now and can have taken the
   *  place of another. */
  readonly #kept: Set<string>;
  readonly #answers: GitAnswers;
  /** A folder of each object store. A commit can take the place of one that is only in another. */
  readonly #stores: string[];

  constructor(
    credited: Record<string, CreditedCommit>,
    walked: WalkedCommit[],
    stores: string[],
    answers: GitAnswers,
  ) {
    this.#stores = stores;
    this.#answers = answers;
    // One that has its own credit has not taken the place of another.
    const hasCredit = (sha: string): boolean => credited[sha] !== undefined && !credited[sha].gone;
    this.#kept = new Set(
      walked.flatMap(({ sha, at, files, tip }) =>
        tip === null || hasCredit(sha) ? [] : files.flatMap(({ path, added }) => (added > 0 ? [`${at} ${path}`] : [])),
      ),
    );
    for (const [sha, { at, files, gone, left, renamed }] of Object.entries(credited)) {
      if (left !== undefined) this.#left.set(sha, left);
      if (gone) {
        this.add({ sha, at, files: Object.keys(files).map((path) => ({ path })) });
        this.noteRenames(Object.entries(renamed ?? {}).flatMap(([path, names]) => names.map((from) => ({ from, path }))));
      } else for (const path of Object.keys(files)) this.#note(path, sha, at);
    }
    for (const { sha, at, files, tip } of walked) {
      this.noteRenames(files);
      if (tip !== null) for (const { path } of files) this.#note(path, sha, at);
    }
  }

  noteRenames(files: { from?: string; path: string }[]): void {
    for (const { from, path } of files) {
      if (from === undefined) continue;
      this.#before.set(path, (this.#before.get(path) ?? new Set()).add(from));
      this.#after.set(from, (this.#after.get(from) ?? new Set()).add(path));
    }
  }

  /** What is known of other names of `files`, for a sweep in which the commits that renamed them
   *  are not read again: each later name to those before it. */
  renamesOf(files: string[]): Pick<CreditedCommit, "renamed"> {
    const names = new Set(files);
    for (const name of names) for (const map of [this.#before, this.#after]) for (const other of map.get(name) ?? []) names.add(other);
    const renamed = [...names].flatMap((name) => (this.#before.has(name) ? [[name, [...this.#before.get(name)!]]] : []));
    return renamed.length === 0 ? {} : { renamed: Object.fromEntries(renamed) };
  }

  /** The names that a file has and had, its own first. */
  #namesOf(path: string): Set<string> {
    const names = new Set([path]);
    for (const name of names) for (const before of this.#before.get(name) ?? []) names.add(before);
    return names;
  }

  #note(path: string, sha: string, at: number): void {
    this.#oldest = Math.min(this.#oldest, at);
    const known = this.#there.get(path);
    if (known === undefined) this.#there.set(path, new Map([[sha, at]]));
    else known.set(sha, at);
  }

  /** For each file of `commit` the commits that the branch at `tip` does not have, and that have
   *  lines it added, as those of a branch that was squashed and kept. One that has little in
   *  common with it, and is not of `amended`, which it was made in place of, is left out unless
   *  they have most of its lines together: some lines are in many files. When it left lines to
   *  others, those and what was made in their place are among them, also if no branch has them. */
  async copiedFrom(
    cwd: string,
    commit: ObservedCommit,
    made: number,
    tip: string,
    amended: string[],
    signal: AbortSignal,
  ): Promise<Map<string, CopiedFile>> {
    const copied = new Map<string, CopiedFile>();
    const changes = await Promise.all(amended.slice(0, 1).map((sha) => this.changedFiles(cwd, sha, commit.sha)));
    const changed = await this.#changedOf(cwd, commit.sha, amended);
    for (const { path, from: before, added } of commit.files) {
      const names = new Set([path, before, ...changes.map((changed) => changed?.get(path)?.from)]);
      const left = this.#left.get(commit.sha)?.[path] ?? [];
      const there = [...names].flatMap((name) => name === undefined ? [] : [
        ...(this.#gone.get(name) ?? []).flatMap(({ sha }) => (left.includes(sha) ? [{ sha, path: name }] : [])),
        ...[...(this.#there.get(name) ?? [])].flatMap(([sha, at]) =>
          sha !== commit.sha && (at <= made || left.length > 0) ? [{ sha, path: name }] : [],
        ),
      ]);
      // An amend can have put any other file of the old commit here, which git calls no rename.
      const others = changed.filter((old) => !names.has(old.path) && changed.some((one) => one.sha === old.sha && one.path === path));
      there.unshift(...others);
      if (added <= 0 || added > LINES_COMPARED || there.length === 0) continue;
      const had = await this.#commitsOf(cwd, tip);
      const all = there.filter(({ sha }) => !had.has(sha));
      const elsewhere = all.slice(-COPIES_COMPARED);
      const inPlace = left.length === 0 ? [] : there.filter(({ sha }) => had.has(sha)).slice(-COPIES_COMPARED);
      const unread = [{ sha: commit.sha, path }, ...elsewhere, ...inPlace].filter(
        (file) => !this.#lines.has(`${file.sha}:${file.path}`),
      );
      if (elsewhere.length === 0 || unread.length > this.#copiesLeft) continue;
      this.#copiesLeft -= unread.length;
      const lines = await this.#linesOf(cwd, commit.sha, path, signal);
      const found = new Set<string>();
      const inWhole = new Set<string>();
      const inHalf = new Set<string>();
      const from: CopiedFile["from"] = [];
      for (const file of elsewhere) {
        const theirs = await this.#linesOf(cwd, file.sha, file.path, signal);
        const same = common(lines, theirs);
        const isAmended = amended.includes(file.sha);
        if (others.includes(file) && same.size < theirs.size / 2) continue;
        if (same.size > 0) from.push({ sha: file.sha, path: file.path, same, whole: isAmended ? 1 : same.size / theirs.size });
        for (const line of same) {
          found.add(line);
          if (same.size >= theirs.size * NEARLY_ALL) inWhole.add(line);
          if (same.size >= theirs.size / 2) inHalf.add(line);
        }
      }
      const merged: CopiedFile["from"] = [];
      for (const { sha, path } of inPlace) {
        const theirs = await this.#linesOf(cwd, sha, path, signal);
        const same = common(lines, theirs);
        if (same.size > 0) merged.push({ sha, path, same, whole: same.size / theirs.size });
      }
      const share = found.size / lines.size;
      const isSquash = inWhole.size > lines.size / 2;
      const isRework = inHalf.size > lines.size / 2;
      const isMost = share > 0.5;
      if (isMost || from.some(({ whole }) => whole >= 0.5)) {
        const isCut = all.length > elsewhere.length;
        copied.set(path, { from, merged, share, of: lines.size, isSquash, isRework, isCut });
      }
    }
    return copied;
  }

  /** Files of commits that were not compared: git refused, or there is too much in them. */
  #unread = new Set<string>();

  /** For each file of `commit` the lines that were in `shas`, the commits it was made in place
   *  of, the latest first. Not for one that `isKnown` says has its credit. */
  async keptFrom(
    cwd: string,
    commit: ObservedCommit,
    shas: string[],
    isKnown: (path: string) => boolean,
    signal: AbortSignal,
  ): Promise<Map<string, KeptLines>> {
    const kept = new Map<string, KeptLines>();
    const changed = await this.changedFiles(cwd, shas[0]!, commit.sha);
    let left = KEPT_COMPARED;
    for (const { path, added } of commit.files) {
      if (added <= 0 || (changed !== null && added <= (changed.get(path)?.added ?? 0))) continue;
      const before = changed?.get(path)?.from ?? path;
      if (isKnown(path) || isKnown(before)) continue;
      left -= 1;
      if (changed === null || added > LINES_COMPARED || left < 0) {
        kept.set(path, { lines: null, had: 0, of: added });
        continue;
      }
      const lines = await this.#linesOf(cwd, commit.sha, path, signal);
      const theirs = new Set<string>();
      for (const sha of shas) for (const line of await this.#linesOf(cwd, sha, before, signal)) theirs.add(line);
      const isUnread = [`${commit.sha}:${path}`, ...shas.map((sha) => `${sha}:${before}`)].some((file) => this.#unread.has(file));
      kept.set(path, { lines: isUnread ? null : common(lines, theirs), had: theirs.size, of: lines.size });
    }
    return kept;
  }

  /** Those of `shas` that the branch at `tip` has. */
  async onBranch(cwd: string, tip: string, shas: string[]): Promise<Set<string>> {
    if (shas.length === 0) return new Set();
    const has = await this.#commitsOf(cwd, tip);
    return new Set(shas.filter((sha) => has.has(sha)));
  }

  async #commitsOf(cwd: string, tip: string): Promise<Set<string>> {
    const known = this.#had.get(tip);
    if (known !== undefined) return known;
    const days = daysSince(this.#oldest);
    const listed = await this.#answers.ask((stop) => listCommits(cwd, null, tip, days, stop));
    const had = new Set(listed?.map(({ sha }) => sha));
    this.#had.set(tip, had);
    return had;
  }

  async #linesOf(
    cwd: string,
    sha: string,
    path: string,
    signal: AbortSignal,
  ): Promise<Set<string>> {
    const key = `${sha}:${path}`;
    const known = this.#lines.get(key);
    await nextTurn();
    if (known !== undefined) return known;
    if (signal.aborted) return new Set();
    const all = await this.#addedLines(cwd, sha, path);
    const isRead = all !== null && all.length <= LINES_COMPARED;
    if (!isRead) this.#unread.add(key);
    const lines = new Set(isRead ? all : []);
    this.#lines.set(key, lines);
    this.#repeated.set(key, isRead ? all.length - lines.size : 0);
    return lines;
  }

  async #addedLines(cwd: string, sha: string, path: string): Promise<string[] | null> {
    for (const store of new Set([cwd, ...this.#stores])) {
      const changes = () => this.#madeBy(store, sha);
      const lines = await this.#answers.ask((stop) => addedLines(store, sha, path, stop, changes));
      if (lines !== null) return lines;
    }
    return null;
  }

  /** The files that differ between two commits, or null when git refuses. */
  async changedFiles(cwd: string, from: string, to: string): Promise<Map<string, FileChange> | null> {
    const key = `${from}..${to}`;
    const known = this.#changed.get(key);
    if (known !== undefined) return known;
    const changed = await this.#answers.ask((stop) => changedFiles(cwd, from, to, stop));
    this.#changed.set(key, changed);
    return changed;
  }

  /** The files that a commit changed, or null when git refuses. */
  async #madeBy(cwd: string, sha: string): Promise<Map<string, FileChange> | null> {
    const key = `${sha}^..${sha}`;
    if (!this.#changed.has(key)) this.#changed.set(key, await this.#answers.ask((stop) => filesOfCommit(cwd, sha, stop)));
    return this.#changed.get(key)!;
  }

  /** File of `commit` to the names it can have had in those it was made from: what an amend
   *  renamed once more has a name that only the old commit knows. The file came with the amend,
   *  and the name went with it. When only one of the two is so, a file was put over another,
   *  and the lines have to say it: `isSure` is false then. */
  async #formerNames(
    cwd: string,
    commit: ObservedCommit,
    amended: string[],
  ): Promise<Map<string, Map<string, { isSure: boolean; isPart?: true }>>> {
    const names = new Map<string, Map<string, { isSure: boolean; isPart?: true }>>();
    const note = (path: string, name: string, isSure = true): void =>
      void names.set(path, (names.get(path) ?? new Map()).set(name, { isSure }));
    const own = new Set(
      commit.files.flatMap(({ path, from, added }) => (added > 0 ? [path, from] : [from])),
    );
    for (const sha of amended) await this.#addOfNobody(cwd, sha);
    // The files of nobody are searched after the others, so that many of them hide none.
    for (const [sha, ofNobody] of amended.flatMap((sha) => [[sha, false], [sha, true]] as const)) {
      const had = [...this.#gone].flatMap(([name, commits]) =>
        commits.some((each) => each.sha === sha && (each.ofNobody ?? false) === ofNobody) ? [name] : [],
      );
      const left = new Set(had.filter((name) => !own.has(name)));
      const changed = had.length === 0 ? null : await this.changedFiles(cwd, sha, commit.sha);
      if (changed === null) continue;
      const found = new Set<string>();
      let toRead = 0;
      for (const { path } of commit.files) {
        const change = changed.get(path);
        if (change?.from === undefined || !left.has(change.from)) continue;
        found.add(path).add(change.from);
        if (isUnchanged(change) || (toRead += 1) <= RENAMES_COMPARED) note(path, change.from);
        else this.isCut = true;
      }
      // For git it is no rename when more was changed with the name.
      const old = [...left].filter((name) => !found.has(name) && changed.get(name)?.added === 0);
      const into = commit.files.filter(({ path, added }) => added > 0 && (changed.get(path)?.added ?? 0) > 0);
      const paths = into.map(({ path }) => path);
      const fresh = paths.filter((path) => {
        const { from, deleted } = changed.get(path)!;
        return from !== undefined || deleted === 0;
      });
      // It can also have dropped or moved a folder with thousands.
      const few = (some: string[], ...others: string[][]): string[] =>
        others.find((each) => some.length * each.length <= RENAMES_COMPARED) ?? [];
      const targets = few(old, paths, fresh, fresh.filter((path) => !found.has(path)));
      const went = targets.length === 0 ? [] : await this.#missingIn(cwd, commit.sha, old);
      const came = went.length === 0 ? [] : await this.#missingIn(cwd, sha, targets.filter((path) => fresh.includes(path)));
      for (const path of went.length === 0 ? [] : targets) {
        for (const name of went) note(path, name, came.includes(path));
      }
      // What has the name of an old file can be another one.
      const anew = into.flatMap(({ path, added }) => (changed.get(path)!.added >= added / 2 ? [path] : []));
      const replaced = had.filter((name) => anew.includes(name) && changed.get(name)!.deleted > 0);
      for (const path of few(replaced, anew)) {
        for (const name of replaced) if (name !== path) note(path, name, false);
      }
    }
    return names;
  }

  /** The credit of a commit does not name the files of nobody. They are in what an amend made of
   *  it all the same, so that no session gets the lines of one. */
  async #addOfNobody(cwd: string, sha: string): Promise<void> {
    const known = [...this.#gone.values()].flat().find((each) => each.sha === sha);
    if (known === undefined || this.#isWhole.has(sha)) return;
    this.#isWhole.add(sha);
    for (const [path, { added }] of (await this.#madeBy(cwd, sha)) ?? []) {
      const isNew = added > 0 && !this.#gone.get(path)?.some((each) => each.sha === sha);
      if (isNew) this.add({ sha, at: known.at, files: [{ path }] }, true);
    }
  }

  /** Those of `paths` that a commit does not have. */
  async #missingIn(cwd: string, sha: string, paths: string[]): Promise<string[]> {
    const missing: string[] = [];
    for (const path of paths) {
      const has = await this.#answers.ask((stop) => hasObject(cwd, `${sha}:${path}`, stop));
      if (has === false) missing.push(path);
    }
    return missing;
  }

  add({ sha, at, files }: { sha: string; at: number; files: { path: string }[] }, ofNobody = false): void {
    for (const { path } of files) {
      const known = this.#gone.get(path);
      if (known === undefined) this.#gone.set(path, [{ sha, at, ofNobody }]);
      else known.push({ sha, at, ofNobody });
    }
  }

  /** The commits with this author time that are gone, the latest first. */
  goneAt(at: number): string[] {
    const gone = [...this.#gone.values()].flat().filter((each) => each.at === at);
    return [...new Set(gone.map(({ sha }) => sha))].reverse();
  }

  /** For each file of `commit` those that it was made in place of, or null when there are
   *  none. A rebase and an amend keep the author time, which can also be typed in for one
   *  that is written anew. A squash does not keep it. Then the lines tell, unless there is
   *  a commit with that author time: next to it, one with the same lines only looks like the
   *  old one. An amend says itself which ones it was made of. Any other with its author time was
   *  undone before, and can have had another file under the name. */
  async takenOver(
    cwd: string,
    commit: ObservedCommit,
    amended: string[],
    isFresh: boolean,
    signal: AbortSignal,
  ): Promise<Map<string, OldFile[]> | null> {
    const taken = new Map<string, OldFile[]>();
    // Below a rebase somebody can have renamed the file, or its folder.
    const originals = isFresh
      ? []
      : [...this.#gone.values()].flat().flatMap(({ sha, at }) => (at === commit.at && sha !== commit.sha ? [sha] : []));
    const former = await this.#formerNames(cwd, commit, [...new Set([...amended, ...originals])]);
    for (const { path, from, added } of commit.files) {
      const alike: OldFile[] = [];
      const parts = new Set<OldFile>();
      const sure = new Set<OldFile>();
      const names = [...this.#namesOf(path), ...(from === undefined ? [] : this.#namesOf(from))];
      const others = former.get(path) ?? new Map<string, { isSure: boolean; isPart?: true }>();
      const isOver = await this.#isPutOver(cwd, commit, path, amended, others, signal);
      for (const name of new Set([...names, ...others.keys()])) {
        for (const { sha, at } of this.#gone.get(name) ?? []) {
          if (signal.aborted) return null;
          if (isOver && amended.includes(sha) && !others.has(name)) continue;
          if (await this.#hasNoneLeft(cwd, [sha, name], amended, [commit.sha, path], signal)) continue;
          const same =
            (name === path || name === from) &&
            (amended.includes(sha)
              ? !(await this.#wasDropped(cwd, name, amended.slice(0, amended.indexOf(sha) + 1)))
              : at === commit.at &&
                !isFresh &&
                (amended.length === 0 || !(await this.#isFromAnother(cwd, [sha, name], amended[0]!, [commit.sha, path], signal))));
          const share =
            !same &&
            added <= LINES_COMPARED &&
            (at === commit.at || !this.#kept.has(`${at} ${name}`))
              ? await this.#shareOf(cwd, [sha, name], [commit.sha, path], signal)
              : 0;
          const old: OldFile = { sha, path: name, ...(others.get(name)?.isPart ? { isLess: true } : {}) };
          if (same || this.#isMoved([sha, name], [commit.sha, path])) sure.add(old);
          if (amended.includes(sha) && share >= NEARLY_ALL) parts.add(old);
          if (same || share >= 0.5) alike.push(old);
        }
      }
      if (alike.length === 0) continue;
      const made = await this.#sourcesOf(cwd, commit.sha, path, alike, amended, signal);
      const { isMade, whole } = made.some((old) => sure.has(old))
        ? { isMade: true, whole: [] }
        : await this.#isMadeOf(cwd, commit.sha, path, made, signal);
      const left = this.#left.get(commit.sha)?.[path] ?? [];
      const less = alike.filter((old) => parts.has(old) || whole.includes(old) || left.includes(old.sha));
      if (made.length > 0 && isMade) taken.set(path, made);
      else if (less.length > 0) taken.set(path, less.map((old) => ({ ...old, isLess: true })));
    }
    return taken.size > 0 ? taken : null;
  }

  /** What was changed since in those of `amended` that a branch still has. With very many a tool
   *  has written all of them anew. */
  async #changedOf(cwd: string, sha: string, amended: string[]): Promise<OldFile[]> {
    if (amended.length === 0) return [];
    const onBranch = new Set([...this.#there.values()].flatMap((commits) => [...commits.keys()]));
    const found: OldFile[] = [];
    for (const old of amended) {
      const changed = onBranch.has(old) ? await this.changedFiles(cwd, old, sha) : null;
      if (changed === null) continue;
      const names = new Set([...changed].flatMap(([name, { from }]) => (from === undefined ? [name] : [name, from])));
      if (names.size <= RENAMES_COMPARED) found.push(...[...names].map((path) => ({ sha: old, path })));
    }
    return found;
  }

  /** Whether all that `now` has of an amend that was undone is from the commits before it, which
   *  still have the credit for that. */
  async #hasNoneLeft(
    cwd: string,
    [sha, path]: [sha: string, path: string],
    amended: string[],
    now: [sha: string, path: string],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (amended.includes(sha)) return false;
    const left = (this.#left.get(sha)?.[path] ?? []).filter((each) => amended.includes(each));
    if (left.length === 0) return false;
    const same = new Set(common(await this.#linesOf(cwd, sha, path, signal), await this.#linesOf(cwd, ...now, signal)));
    for (const each of left) for (const line of await this.#linesOf(cwd, each, path, signal)) same.delete(line);
    return same.size === 0;
  }

  /** Whether what `path` has came from another file of an amended commit, and nothing from the
   *  one that had its name. Of `former` those are taken out that the lines do not confirm. */
  async #isPutOver(
    cwd: string,
    commit: ObservedCommit,
    path: string,
    amended: string[],
    former: Map<string, { isSure: boolean; isPart?: true }>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const has = (name: string): string[] =>
      (this.#gone.get(name) ?? []).flatMap(({ sha }) => (amended.includes(sha) ? [sha] : []));
    const unsure = [...former].flatMap(([name, { isSure }]) => (isSure ? [] : [name]));
    if (unsure.length === 0) return false;
    const lines = await this.#linesOf(cwd, commit.sha, path, signal);
    const isFrom = new Set<string>();
    const isMost = new Set<string>();
    const together = new Map<string, Set<string>>();
    for (const name of former.keys()) {
      for (const sha of has(name)) {
        const theirs = await this.#linesOf(cwd, sha, name, signal);
        const isThere =
          commit.files.some((file) => file.path === name) &&
          (await this.#shareOf(cwd, [sha, name], [commit.sha, name], signal)) >= 0.5;
        const same = common(lines, theirs);
        if (isThere || same.size === 0) continue;
        if (same.size >= lines.size * NEARLY_ALL) isFrom.add(name);
        if (same.size < theirs.size * NEARLY_ALL) continue;
        // With more to it since, it is that of a session only if one edited it.
        if (has(path).includes(sha) && same.size >= lines.size / 2) isMost.add(name);
        together.set(name, new Set([...(together.get(name) ?? []), ...same]));
      }
    }
    if (new Set([...together.values()].flatMap((same) => [...same])).size >= lines.size * NEARLY_ALL) {
      for (const name of together.keys()) isFrom.add(name);
    }
    for (const name of unsure) {
      if (isFrom.has(name)) continue;
      if (isMost.has(name)) former.set(name, { isSure: false, isPart: true });
      else former.delete(name);
    }
    let isOver = isFrom.size + isMost.size > 0;
    for (const sha of isOver ? has(path) : []) {
      isOver &&= (await this.#shareOf(cwd, [sha, path], [commit.sha, path], signal)) < 0.5;
    }
    return isOver;
  }

  /** Whether one of several amends, the latest first, had a file no more that the first commit had
   *  under this name. What has the name now is another one. */
  async #wasDropped(cwd: string, path: string, amended: string[]): Promise<boolean> {
    for (let index = amended.length - 1; index > 0; index -= 1) {
      const changed = await this.changedFiles(cwd, amended[index]!, amended[index - 1]!);
      const change = changed?.get(path);
      if (change === undefined && ![...(changed?.values() ?? [])].some(({ from }) => from === path)) continue;
      if (change !== undefined && (change.added > 0 || change.deleted === 0)) continue;
      if ((await this.#answers.ask((stop) => hasObject(cwd, `${amended[index - 1]}:${path}`, stop))) === false) {
        return true;
      }
    }
    return false;
  }

  /** Whether an amend that was undone since had put other files of the old commit under a name.
   *  Asked only of a file of which less than half is as it was. */
  async #isFromAnother(
    cwd: string,
    [sha, path]: [sha: string, path: string],
    before: string,
    now: [sha: string, path: string],
    signal: AbortSignal,
  ): Promise<boolean> {
    const changed = await this.changedFiles(cwd, before, sha);
    const change = changed?.get(path);
    if (changed !== null && change === undefined) return false;
    const all = (await this.#madeBy(cwd, sha))?.get(path)?.added ?? 0;
    if (change !== undefined && change.from === undefined && change.added < all / 2) return false;
    const renamed = new Set([...(changed?.values() ?? [])].map(({ from }) => from));
    // From git: those that the undone amend had the credit for are not known here any more.
    const old = await this.#madeBy(cwd, before);
    if (old === null) return true; // nobody knows
    const others = [...old].flatMap(([name, { added }]) =>
      name !== path && added > 0 && (changed?.has(name) || renamed.has(name)) ? [name] : [],
    );
    // With so many a tool has written all of them anew.
    if (others.length > RENAMES_COMPARED) return false;
    if ((await this.#shareOf(cwd, now, [sha, path], signal)) >= 0.5) return false;
    const lines = await this.#linesOf(cwd, sha, path, signal);
    const theirs = new Set<string>();
    for (const name of others) {
      for (const line of common(await this.#linesOf(cwd, before, name, signal), lines)) theirs.add(line);
    }
    return theirs.size > 0 && theirs.size >= lines.size / 2;
  }

  /** Those of `old` that have lines of a file. When all that one has of it, and more, is in another
   *  file of the same commit, or in one of a later amend, that is nearly whole there or nearly all
   *  of it, the lines are from that one. */
  async #sourcesOf(
    cwd: string,
    sha: string,
    path: string,
    old: OldFile[],
    amended: string[],
    signal: AbortSignal,
  ): Promise<OldFile[]> {
    if (old.length < 2 || old.every((each) => each.path === path)) return old;
    const lines = await this.#linesOf(cwd, sha, path, signal);
    const repeated = (of: string, name: string): number => this.#repeated.get(`${of}:${name}`) ?? 0;
    const found: { old: OldFile; same: Set<string>; isWhole: boolean; isKept: boolean; share: number }[] = [];
    for (const each of old) {
      const theirs = await this.#linesOf(cwd, each.sha, each.path, signal);
      const same = common(theirs, lines);
      const isKept =
        each.path === path || this.#changed.get(`${each.sha}..${sha}`)?.get(path)?.from === each.path;
      const isWhole = isKept || same.size >= Math.min(theirs.size, lines.size) * NEARLY_ALL;
      found.push({ old: each, same, isWhole, isKept: each.path === path, share: same.size / theirs.size });
    }
    type Found = (typeof found)[number];
    const isIn = (one: Found, other: Found): boolean => {
      const [sha, otherSha] = [one.old.sha, other.old.sha];
      if (!other.isWhole || common(one.same, other.same).size < one.same.size) return false;
      if (sha !== otherSha) return amended.includes(otherSha) && amended.indexOf(otherSha) < amended.indexOf(sha);
      if (one.same.size === other.same.size) return false;
      // What was changed of it is not found, and can be in it all the same.
      return other.isKept || one.share < 0.5 || one.share >= NEARLY_ALL;
    };
    return found
      .filter(
        (one) =>
          !found.some(
            (other) =>
              isIn(one, other) &&
              // Both can be in it, with the lines that they share twice.
              repeated(sha, path) - repeated(other.old.sha, other.old.path) < Math.max(1, one.same.size),
          ),
      )
      .map((each) => each.old);
  }

  /** Whether a file was put together from `old`, and which of them are nearly whole in it: half
   *  of it or more is from there, as with fewer the others were written by somebody else, and it
   *  is nearly all of one of them or nearly all from them. Two that were written for the same purpose have much in common. */
  async #isMadeOf(
    cwd: string,
    sha: string,
    path: string,
    old: OldFile[],
    signal: AbortSignal,
  ): Promise<{ isMade: boolean; whole: OldFile[] }> {
    const lines = await this.#linesOf(cwd, sha, path, signal);
    const known = new Set<string>();
    const whole: OldFile[] = [];
    for (const each of old) {
      const theirs = await this.#linesOf(cwd, each.sha, each.path, signal);
      const same = common(theirs, lines);
      if (same.size >= theirs.size * NEARLY_ALL) whole.push(each);
      for (const line of same) known.add(line);
    }
    return { isMade: known.size >= lines.size * (whole.length > 0 ? 0.5 : NEARLY_ALL), whole };
  }

  /** Whether git said already that the one is the other under a new name and nothing else. */
  #isMoved([sha, name]: [sha: string, path: string], [into, path]: [sha: string, path: string]): boolean {
    const change = this.#changed.get(`${sha}..${into}`)?.get(path);
    return change?.from === name && isUnchanged(change);
  }

  /** How much of what one commit added to a file another has too: 1 is all. */
  async #shareOf(
    cwd: string,
    file: [sha: string, path: string],
    other: [sha: string, path: string],
    signal: AbortSignal,
  ): Promise<number> {
    if (this.#isMoved(file, other)) return 1;
    const lines = await this.#linesOf(cwd, ...file, signal);
    const others = await this.#linesOf(cwd, ...other, signal);
    return lines.size === 0 ? 0 : common(lines, others).size / lines.size;
  }
}
