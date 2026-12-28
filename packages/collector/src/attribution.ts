/**
 * attribution.ts — the (COMMIT × FILE) attribution walk (HEAD-TO-HEAD ADR-H1).
 *
 * The unit of attribution is one file's added lines inside one commit. For each file
 * `f` in commit `C`, the agents that edited `fileId(f)` between f's PREVIOUS commit and
 * C are looked up in the file-touch ledger, and:
 *
 *   exactly one agent  → ATTRIBUTED    (its lines enter that agent's survival legs)
 *   two or more        → CONTESTED     (excluded from every agent; COUNTED and shown)
 *   none               → UNATTRIBUTED  (yours: a hand edit, a script, or capture was off)
 *
 * Each worktree and clone has windows of its own, and a commit that was made in place of others
 * takes over their credit (attributeCommits below).
 *
 * WHY THE FILE, AND NOT THE SESSION OR THE LINE:
 *
 *   The SESSION window is what shipped, and it is only correct while exactly one agent
 *   exists. It attributes EVERY commit landed between a session's start and end to that
 *   session — including files the human wrote by hand and files the other agent wrote.
 *   Tier 2 exists to break the one-agent assumption, so it cannot stand on it.
 *
 *   The LINE would be strictly more honest in principle, and is rejected on evidence:
 *   maintaining per-line provenance means observing EVERY mutation of a file, and we
 *   observe none of the hand edits, `git checkout`s, or script writes that measured out
 *   at ~55% of committed lines on this machine. Its failure mode is SILENT OVER-COUNTING.
 *   The file's failure mode is a countable exclusion. Given the choice, fail loudly.
 *
 * The three buckets are the honesty contract. `attributed` is never allowed to imply
 * `total`: a surface that renders an agent's line count without also rendering what it
 * could not attribute is claiming a completeness the capture does not have.
 *
 * PURE + I/O-free: `fileIdOf` is injected so the walk is testable without a salt, a
 * repo, or a filesystem.
 */
import type { AgentId } from "@seorak/types";
import type { ObservedCommit } from "./git.ts";
import { type FileTouchLedger, type TouchClaim, agentsTouching } from "./ledger.ts";
import { type FolderLook, wasUndone } from "./undone-edits.ts";

export type FileVerdict =
  | { kind: "attributed"; agent: AgentId; sessionId: string }
  | { kind: "contested"; agents: AgentId[] }
  | { kind: "unattributed" };

/** One attributed file inside one commit. `path` and `sha` are LOCAL ONLY. */
export interface AttributedFile {
  path: string;
  added: number;
  /** How many of them its session earns: not those that a commit of another branch has too, and
   *  that count there. */
  earned: number;
  /** Those commits, each with the name the file has there. */
  left: Pick<OldFile, "sha" | "path">[];
  verdict: FileVerdict;
  /** When its lines came to be in a commit, epoch ms. An amend keeps the author time. */
  landedAt: number;
}

export interface AttributedCommit {
  sha: string;
  at: number;
  /** LOCAL ONLY, see LandedCommit. */
  toplevel: string;
  branch: string | null;
  files: AttributedFile[];
}

/** The window-level coverage split. Every committed added line lands in exactly one of
 *  these three, so `attributed + contested + unattributed` is the whole denominator and
 *  no line is invented or lost. */
export interface CoverageTotals {
  /** agent → added lines attributed solely to it. Keyed on `string`, not `AgentId`:
   *  the agent union is OPEN (a third tool must not need a type change here), and a
   *  Record over an open union would demand the known literals as required keys. */
  byAgent: Record<string, number>;
  /** Added lines in files two or more agents edited in the same window. */
  contested: number;
  /** Added lines in files NO tracked agent edited: your own hand edits, script- or
   *  Bash-written files, and anything committed while capture was off. Also those that count
   *  with a commit of another branch. */
  unattributed: number;
}

/**
 * The per-file state the walk carries BETWEEN ticks: each file's most recent observed
 * commit time. It bounds the touch window, and it must persist, because commit N and
 * commit N+1 for one file are routinely observed on different daemon ticks.
 */
export type LastCommitAt = Record<string, number>;

/** Git dates a commit to the second it was made in, and edits are dated to the millisecond.
 *  So a commit takes every edit up to the last millisecond of its second. */
const REST_OF_SECOND_MS = 999;

/** A commit as the walk hands it over. LOCAL ONLY. */
export interface LandedCommit extends ObservedCommit {
  /** The folders whose edits can be in it. One when git knows where it was made. */
  folders: string[];
  /** Those to look in when nobody edited its files in the ones above. */
  otherwise?: string[];
  /** When its files were as they are in it: its author time, unless it was amended since. */
  until: number;
  /** The same for each file that an amend left as it was: when the commit before was made. */
  settled?: Map<string, number>;
  /** When somebody had settled a conflict, for a copy that git stopped at. What was edited for
   *  that is in it, and nobody has it, as nobody can tell it from the lines of the original. */
  stoppedUntil?: number;
  /** File to those in commits that no branch has any more, whose lines are in it now. */
  insteadOf?: Map<string, OldFile[]>;
  /** Whether it is on no branch itself. What was edited for it is used up all the same, and
   *  goes to the commit that has its lines, if one does. */
  abandoned?: true;
  /** For such a one what CreditedCommit has of it. */
  renamed?: Record<string, string[]>;
  /** For each file the commits of other branches that together have most of its lines. */
  copyOf?: Map<string, CopiedFile>;
  /** The commits it was amended from, which another branch can still have. */
  amendedFrom?: string[];
  /** The commits in whose place it was written, as by an amend or after a soft reset, when the
   *  last of them was made, and what it has of theirs. */
  onTopOf?: { shas: string[]; made: number; kept: Map<string, KeptLines> };
  /** Whether it was written in one of the folders, or amended there. Any other that has the
   *  author time of a commit is a copy of it, unless its branch has both. */
  fresh?: true;
  /** Those of its author time that its branch has as well. */
  beside?: Set<string>;
  /** Whether it was walked before, and is here because a commit whose lines it has is gone, or
   *  because a branch has it again. Nothing is used up for it now. */
  again?: true;
  /** Whether its credit is only known from the survival records. That stays as it is, and what
   *  was edited for it is used up. */
  known?: true;
  /** Whether it is here because a branch has it that had none in the last sweep, as when a
   *  rebase stopped. Nobody asked then whose lines are in it. */
  back?: true;
  /** Whether it is a merge. Its files are those that were edited for it, with no lines: git
   *  counts none for a merge. */
  merge?: true;
  /** A folder that has it, for whoever asks git about it later. */
  toplevel: string;
  /** The branch that folder is on. */
  branch: string | null;
}

/** The lines of a file that were in the commits before, null when git did not say, how many these
 *  had, and how many the file has now. */
export interface KeptLines {
  lines: Set<string> | null;
  had: number;
  of: number;
}

/** So much of a file can be the same in another by accident, as an import is. */
const ACCIDENT = 0.1;

/** A file of a commit that another was made in place of. */
export interface OldFile {
  sha: string;
  path: string;
  /** Whether it is the newer of the two: an amend that was undone. */
  newer?: boolean;
  /** Whether it is nearly whole in the new one, but less than half of that. The others can have
   *  been written by somebody else, so only its own session takes it along. */
  isLess?: true;
}

/** The commits that have lines of a file, and how much of it: 1 is all. */
export interface CopiedFile {
  /** Each with the lines that are the same, and how much of its own that is: 1 is all, and also
   *  what stands for one that was amended to this. */
  from: (OldFile & { same: Set<string>; whole: number })[];
  /** Those that its own branch has as well, and that can be in the place of one it left lines to. */
  merged: CopiedFile["from"];
  share: number;
  /** How many lines the file has. */
  of: number;
  /** Whether most of it is from commits that are in it nearly whole. */
  isSquash: boolean;
  /** Whether most of it is from commits of which half or more is in it. */
  isRework: boolean;
  /** Whether it was compared with the newest only, and others can have more of it. */
  isCut: boolean;
}

/** So much of a file is the same that whoever edited it cannot have written it anew. */
export const NEARLY_ALL = 0.9;

/** Who has the lines a commit added to its files: the session, or null for a file that more
 *  than one agent edited. Files of nobody are left out. */
export interface CreditedCommit {
  /** Its author time, by which the commit that takes its place is found. */
  at: number;
  files: Record<string, string | null>;
  /** File to the commits of other branches that count some of its lines in its place. */
  left?: Record<string, string[]>;
  /** Whether no branch has it any more, so that another may take its place. */
  gone?: true;
  /** For one that is gone, each later name of a file to those it had before. */
  renamed?: Record<string, string[]>;
}

/** What stands for every folder among them: commits from before the first walk, and from
 *  versions that did not tell folders apart. */
export const ANY_FOLDER = "";

/** Every file of ANY_FOLDER, where git cannot say which ones were committed at a time. */
export const ANY_FILE = "";

export interface AttributionWalk {
  commits: AttributedCommit[];
  coverage: CoverageTotals;
  /** Folder to each file's most recent commit there, for the caller to persist. */
  folders: Record<string, LastCommitAt>;
  /** Commit to who was credited with it, for the caller to persist. */
  credited: Record<string, CreditedCommit>;
  /** Session to the commits whose credit another commit has now. */
  replaced: Record<string, string[]>;
}

/**
 * attributeCommits(commits, opts) — walk commits OLDEST FIRST, attributing each file.
 *
 * An edit is known by the full path of the file, and a repository can have several folders. So
 * each folder has windows of its own: what was edited in it goes into the next commit that is
 * made in it, and never into one that another worktree or clone made of its own copy. When
 * nobody knows where a commit was made, the edits of every folder it can be from count, and
 * edits in two of them make it contested.
 *
 * `windowFloorMs` is the walk's lower time boundary (the cold-start backfill horizon). A file
 * whose previous commit is unknown, because it predates everything we have walked, uses the
 * floor rather than 0. That is what stops a cold start from reaching back and charging an agent
 * for a touch that had ALREADY been committed before the window opened.
 *
 * Oldest-first is required, not stylistic: each commit updates its folder's times, which are
 * the very bound the NEXT commit to that file uses.
 *
 * A window begins where the last one ended, so no edit is charged twice, and a commit that is
 * no later than the last one claims nothing. A commit that adds no line to a file ends the
 * window of that file all the same. A commit that was made in place of others, by an
 * amend, a rebase or a squash, takes over who they were credited to, along with what was
 * edited since.
 */
export function attributeCommits(
  commits: LandedCommit[],
  opts: {
    ledger: FileTouchLedger;
    windowFloorMs: number;
    fileIdOf: (absPath: string) => string;
    /** What earlier walks returned. */
    folders?: Record<string, LastCommitAt>;
    credited?: Record<string, CreditedCommit>;
    /** Folder to when it was seen to be gone, or was made. What had been edited there before
     *  is not in it. */
    emptied?: Record<string, number>;
    /** Folder to what the last look saw in it: edits that were undone by then do not count. */
    looks?: Record<string, FolderLook>;
    /** How old a commit is when its survival has been reported. */
    reportedAfterMs?: number;
  },
): AttributionWalk {
  const folders = { ...opts.folders };
  const credited = { ...opts.credited };
  const replaced: Record<string, string[]> = Object.create(null);
  const coverage: CoverageTotals = { byAgent: {}, contested: 0, unattributed: 0 };
  const out: AttributedCommit[] = [];

  /** When `path` was last committed in `folder`, or 0. */
  const lastIn = (folder: string, path: string): number => {
    const at: unknown = folders[folder]?.[path];
    return typeof at === "number" ? at : 0;
  };
  /** Author time to the commits that have credit. */
  const byTime = new Map<number, string[]>();
  const noteTime = (sha: string, at: number): void => {
    byTime.set(at, [...(byTime.get(at) ?? []), sha]);
  };
  /** The commits that left lines to others. */
  const leaving = new Set<string>();
  for (const [sha, { at, left }] of Object.entries(credited)) {
    noteTime(sha, at);
    if (left !== undefined) leaving.add(sha);
  }
  /** What counted with `old` counts with `current` now, also what others left to it. */
  const passOn = (old: string, current: string): void => {
    for (const sha of leaving) {
      const { left, ...commit } = credited[sha] ?? {};
      if (left === undefined || !Object.values(left).some((shas) => shas.includes(old))) continue;
      const renamed = Object.entries(left).map(([path, shas]) => [
        path,
        shas.map((each) => (each === old ? current : each)),
      ]);
      credited[sha] = { ...(commit as CreditedCommit), left: Object.fromEntries(renamed) };
    }
  };

  /** Who has the credit for files of other commits that a branch still has, but for those that
   *  left it the lines that `commit` has. */
  const holdersOf = (commit: LandedCommit, old: OldFile[]): (string | null)[] =>
    old.flatMap(({ sha, path }) => {
      const other = sha === commit.sha ? undefined : credited[sha];
      if (other === undefined || other.gone || !Object.hasOwn(other.files, path)) return [];
      if (other.left?.[path]?.includes(commit.sha)) return [];
      return [other.files[path]!];
    });

  /** Who holds the credit for these lines with another commit that a branch still has, and
   *  whether that is sure, so that edits of the file do not speak against it, or is when they
   *  are the holders' own. */
  const copied = (
    commit: LandedCommit,
    path: string,
  ): { holders: (string | null)[]; isSure: boolean; isRework: boolean; isPart?: boolean } => {
    const same = commit.fresh
      ? []
      : holdersOf(
          commit,
          (byTime.get(commit.at) ?? []).flatMap((sha) => (commit.beside?.has(sha) ? [] : [{ sha, path }])),
        );
    if (same.length > 0) return { holders: same, isSure: true, isRework: true };
    const copy = commit.copyOf?.get(path);
    const isPart = copy !== undefined && copy.share <= 0.5;
    if (copy === undefined || (isPart && !copy.from.some(({ sha }) => commit.amendedFrom?.includes(sha)))) {
      return { holders: [], isSure: false, isRework: false };
    }
    return {
      holders: holdersOf(commit, copy.from),
      isSure: copy.isSquash || copy.share >= NEARLY_ALL,
      isRework: copy.isRework,
      isPart,
    };
  };

  /** How many of the lines that `commit` added to a file count with no other commit, and which
   *  have the rest. A session has half of an earlier try of its own again, but two can write much
   *  the same, each its own. What a commit was left it keeps when its branch is deleted, unless
   *  the lines were taken over from it. Of a copy all that the others have is theirs. */
  const ownLines = (
    commit: LandedCommit,
    { path, added }: { path: string; added: number },
    sessionId: string,
    isCopy: boolean,
  ): Pick<AttributedFile, "earned" | "left"> => {
    const copy = commit.copyOf?.get(path);
    const before = credited[commit.sha]?.left?.[path] ?? [];
    const from = [...(copy?.from ?? []), ...(copy?.merged ?? []).filter(({ sha }) => before.includes(sha))];
    const others = from.filter((old) => {
      const kept = before.includes(old.sha) ? credited[old.sha]?.files[old.path] : undefined;
      return [...holdersOf(commit, [old]), ...(kept === undefined ? [] : [kept])].some(
        (holder) => isCopy || old.whole >= (holder === sessionId ? 0.5 : NEARLY_ALL),
      );
    });
    if (others.length === 0) return { earned: added, left: [] };
    // Among them can be what a person wrote, and then nobody has it.
    const theirs = new Set((isCopy ? from : others).flatMap(({ same }) => [...same]));
    return {
      earned: Math.floor((added * (copy!.of - theirs.size)) / copy!.of),
      left: others.map(({ sha, path }) => ({ sha, path })),
    };
  };

  /** Whether lines of a file were in the commit that this one was made in place of, and nobody
   *  has them, while all the edits came after it. A person wrote them, and they cannot be told
   *  apart from what was added. */
  const hasUnknown = (
    { at, onTopOf, amendedFrom, insteadOf, copyOf }: LandedCommit,
    path: string,
    names: string[],
    edits: TouchClaim[],
  ): boolean => {
    const kept = onTopOf?.kept.get(path);
    if (onTopOf === undefined || kept === undefined || edits.length === 0) return false;
    if (edits.some((edit) => edit.at <= onTopOf.made + REST_OF_SECOND_MS)) return false;
    const others = copyOf?.get(path)?.from.filter(({ sha, path }) => Object.hasOwn(credited[sha]?.files ?? {}, path));
    const known = new Set(others?.flatMap(({ same }) => [...same]));
    const unknown = [...(kept.lines ?? [])].filter((line) => !known.has(line));
    // The log of HEAD does not say whether a reset left the lines in the file or took them out.
    const enough = amendedFrom === undefined ? kept.had / 2 : Math.min(kept.had / 2, kept.of * ACCIDENT);
    if (kept.lines !== null && (unknown.length === 0 || unknown.length < enough)) return false;
    // The one before can be a copy that no sweep has seen, of a commit with the same author time.
    const shas = [...onTopOf.shas, ...(amendedFrom ?? []), ...(byTime.get(at) ?? [])];
    const before = shas.flatMap((sha) => names.map((name) => ({ sha, path: name })));
    return ![...before, ...(insteadOf?.get(path) ?? [])].some((old) =>
      Object.hasOwn(credited[old.sha]?.files ?? {}, old.path),
    );
  };

  /** Whether one of the claims is of another session than the holder. */
  const byOther = (holder: string | null, claims: { sessionId: string }[]): boolean =>
    claims.some(({ sessionId }) => holder !== null && sessionId !== holder);

  /** Whether the session had edited the file when `commit` was made. */
  const hadEdited = (sessionId: string, commit: LandedCommit, names: string[]): boolean =>
    [...commit.folders, ...(commit.otherwise ?? [])].some((folder) =>
      names.some((name) =>
        opts.ledger.touches[opts.fileIdOf(`${folder}/${name}`)]?.some(
          (touch) =>
            touch.sessionId === sessionId && touch.at <= commit.until + REST_OF_SECOND_MS,
        ),
      ),
    );

  /** Commit to who had the credit for those of its files that another has it for now, and which. */
  const given = new Map<string, Map<string, { holder: string | null; to: OldFile }>>();
  /** How many lines each commit of this walk added to its files. */
  const sizes = new Map(commits.map(({ sha, files }) => [sha, new Map(files.map(({ path, added }) => [path, added]))]));

  const changed = new Set<string>();
  /** The times of `folder`, for this walk to change. */
  const timesOf = (folder: string): LastCommitAt => {
    if (!changed.has(folder)) folders[folder] = { ...folders[folder] };
    changed.add(folder);
    return folders[folder]!;
  };

  /** Who edited `path` in `folder` since it was last committed there. */
  const claimsIn = (folder: string, path: string, until: number): TouchClaim[] => {
    const emptied = opts.emptied?.[folder] ?? Infinity;
    const anywhere = Math.max(lastIn(ANY_FOLDER, path), lastIn(ANY_FOLDER, ANY_FILE));
    const known = Math.max(lastIn(folder, path), anywhere);
    const last = until > emptied ? Math.max(known, emptied) : known;
    return agentsTouching(
      opts.ledger,
      opts.fileIdOf(`${folder}/${path}`),
      Math.max(last + REST_OF_SECOND_MS, opts.windowFloorMs),
      until + REST_OF_SECOND_MS,
    ).filter((claim) => !wasUndone(opts.looks?.[folder], path, claim, until));
  };

  for (const commit of commits) {
    if (credited[commit.sha] !== undefined && !commit.again && !commit.known) continue; // another clone had it first
    const held = credited[commit.sha]?.files ?? {};
    const counts = !commit.abandoned && !commit.again;
    const over = new Set<string>();
    const givers = new Set<string>();
    const opened = new Set<string>();
    /** Takes a file out of an old commit. Its files are copied once and not for each of them. */
    const takeFrom = ({ sha, path }: OldFile): void => {
      if (!opened.has(sha)) credited[sha] = { ...credited[sha]!, files: { ...credited[sha]!.files } };
      opened.add(sha);
      delete credited[sha]!.files[path];
    };
    const files: AttributedFile[] = [];
    const holders = new Map<string, string | null>();

    for (const file of commit.files) {
      // The file's PREVIOUS commit bounds the window below. Unknown → the walk floor,
      // never 0: an unbounded window would reach past the previous commit and charge an
      // agent twice for work that already landed.
      const names = file.from === undefined ? [file.path] : [file.from, file.path];
      const until = commit.settled?.get(file.path) ?? commit.until;
      const claimingOf = (among: string[]) =>
        (commit.again ? [] : among)
          .map((folder) => ({
            folder,
            claims: names.flatMap((name) => claimsIn(folder, name, until)),
          }))
          .filter(({ claims }) => claims.length > 0);
      let claiming = claimingOf(commit.folders);
      if (claiming.length === 0) claiming = claimingOf(commit.otherwise ?? []);
      const known = !commit.again && commit.folders.length === 1 && !commit.otherwise?.length;
      for (const folder of known ? commit.folders : claiming.map((each) => each.folder)) {
        for (const name of names) {
          timesOf(folder)[name] = Math.max(lastIn(folder, name), until, commit.stoppedUntil ?? 0);
        }
      }

      const edits = claiming.flatMap((each) => each.claims).sort((a, b) => a.at - b.at);
      const claims = edits.map(({ agent, sessionId }) => ({ agent: agent as AgentId | undefined, sessionId }));
      if (file.added <= 0 || commit.known) continue; // no denominator, nothing to attribute

      // What an amend took over that was undone since goes back as it was.
      const isUndone = (sha: string): boolean =>
        sha !== commit.sha && !commit.amendedFrom!.includes(sha);
      // One that is still on a branch keeps it, and what went on from there is not here to give.
      const canGive = ({ sha, path }: OldFile): boolean =>
        isUndone(sha) && credited[sha]?.gone === true && Object.hasOwn(credited[sha].files, path);
      const back = (commit.amendedFrom?.length ? (commit.insteadOf?.get(file.path) ?? []) : []).flatMap(
        ({ sha, path }) => {
          const last = given.get(sha)?.get(path);
          if (last === undefined || isUndone(sha) || !canGive(last.to)) return [];
          return [{ sha, path, ...last, since: credited[last.to.sha]!.files[last.to.path]! }];
        },
      );
      for (const { to } of back) {
        takeFrom(to);
        givers.add(to.sha);
      }
      const sources = (commit.insteadOf?.get(file.path) ?? []).filter(
        ({ sha }) => back.length === 0 || !isUndone(sha),
      );
      const old = sources.flatMap(({ sha, path, newer, isLess }) => {
        const { at, files } = credited[sha] ?? { at: 0, files: {} };
        if (!Object.hasOwn(files, path)) return [];
        const holder = files[path]!;
        const writers = Object.hasOwn(held, file.path) ? [held[file.path]!] : claims.map((c) => c.sessionId);
        if (isLess && (writers.length === 0 || writers.some((writer) => writer !== holder))) return [];
        // What an amend added is not in the commit that is back in its place.
        const wasAdded = newer && (!commit.again || at === commit.at);
        if (wasAdded && holder !== null && !hadEdited(holder, commit, names)) return [];
        return [{ sha, path, at, holder }];
      });
      // One session gets a file. What was reported for the others would stay beside that, and
      // the same lines would count twice, so then everything is left as it is.
      const reported =
        new Set([...old.map(({ holder }) => holder), ...claims.map((c) => c.sessionId)]).size > 1 &&
        old.some(({ at }) => commit.until - at >= (opts.reportedAfterMs ?? Infinity));
      // Two files of one commit were put together, each of another session or one of nobody.
      const holderOf = ({ sha, path }: OldFile): string | null | undefined =>
        given.get(sha)?.has(path) ? given.get(sha)!.get(path)!.holder : credited[sha]?.files[path];
      const isJoined = [...old, ...back].some((a) =>
        sources.some((b) => a.sha === b.sha && a.holder !== holderOf(b)),
      );
      // What comes back to the session was its own, though no commit has the credit for it here.
      const isOwn = back.some(({ holder }) => edits.every(({ sessionId }) => sessionId === holder));
      const isUnknown = !isOwn && hasUnknown(commit, file.path, names, edits);
      let shared = reported || isJoined || isUnknown;
      let hasMore = false;
      const inherited: typeof claims = [];
      for (const { sha, path, holder } of reported ? [] : old.sort((a, b) => a.at - b.at)) {
        if (!over.has(sha)) passOn(sha, commit.sha);
        over.add(sha);
        given.set(sha, (given.get(sha) ?? new Map()).set(path, { holder, to: { sha: commit.sha, path: file.path } }));
        takeFrom({ sha, path });
        if (holder === null) shared = true;
        else inherited.push({ agent: opts.ledger.agents[holder], sessionId: holder });
      }
      for (const { sha, path, holder, to, since } of back) {
        // Another session went on in the amend. A reset can have left its lines in the folder.
        const size = sizes.get(to.sha)?.get(to.path) ?? 0;
        if (since !== holder && file.added >= size) {
          if (since === null || file.added > size || (sizes.get(sha)?.get(path) ?? size) === size) shared = true;
          else claims.push({ agent: opts.ledger.agents[since], sessionId: since });
        }
        given.get(sha)!.set(path, { holder, to: { sha: commit.sha, path: file.path } });
        if (holder === null) shared = true;
        else inherited.unshift({ agent: opts.ledger.agents[holder], sessionId: holder });
      }
      claims.unshift(...inherited);
      if (Object.hasOwn(held, file.path)) {
        // It had its credit already. What it took over is in that, but for one that is back.
        const holder = held[file.path]!;
        if (!commit.back) {
          claims.length = 0;
          shared = false;
        }
        shared ||= holder === null;
        if (holder !== null) claims.push({ agent: opts.ledger.agents[holder], sessionId: holder });
      }
      if (!commit.abandoned && (!Object.hasOwn(held, file.path) || commit.back)) {
        const { holders: others, isSure, isRework, isPart } = copied(commit, file.path);
        const byAnother = claims.some(({ sessionId }) => !others.includes(sessionId));
        // Two agents that were asked for the same have much in common, and each its own edits.
        const isCopy = isPart
          ? others.some((holder) => byOther(holder, claims))
          : isSure || claims.length === 0 || (isRework && !byAnother);
        // Its own session can have gone on with it. Then what was added since is counted here.
        hasMore = isCopy && !byAnother && claims.length > 0 && commit.copyOf?.get(file.path)?.isCut === false;
        if (others.length > 0 && isCopy && !hasMore) {
          // Rather nobody than twice, also for what it took over.
          claims.length = 0;
          shared ||= byAnother;
        }
        // However much was added since, the lines of another session are in it as well.
        // What was there before the last commit that it is from was judged with that.
        const last = commit.amendedFrom?.findIndex((sha) => sources.some((source) => source.sha === sha)) ?? -1;
        shared ||= commit.amendedFrom?.slice(0, last < 0 ? undefined : last + 1).some((sha) => {
          const theirs = credited[sha]?.files ?? {};
          const from = (commit.insteadOf?.get(file.path) ?? []).filter((old) => old.sha === sha);
          return (
            // Not when another file was put over it.
            (from.length === 0 || from.some(({ path }) => path === file.path)) &&
            Object.hasOwn(theirs, file.path) &&
            claims.some(({ sessionId }) => sessionId !== theirs[file.path])
          );
        }) ?? false;
      }
      const agents = new Set(claims.map(({ agent }) => agent));
      const sessions = new Set(claiming.flatMap((each) => each.claims.map((c) => c.sessionId)));
      const newest = claims.at(-1);

      let verdict: FileVerdict;
      let own: Pick<AttributedFile, "earned" | "left"> = { earned: 0, left: [] };
      if (agents.size > 1 || (claims.length > 0 && claiming.length > 1 && sessions.size > 1) || shared) {
        verdict = { kind: "contested", agents: [...agents].flatMap((agent) => agent ?? []).sort() };
        if (counts) coverage.contested += file.added;
        holders.set(file.path, null);
      } else if (newest?.agent === undefined) {
        verdict = { kind: "unattributed" };
        if (counts) coverage.unattributed += file.added;
      } else {
        verdict = { kind: "attributed", agent: newest.agent, sessionId: newest.sessionId };
        own = ownLines(commit, file, newest.sessionId, hasMore);
        if (counts) {
          coverage.byAgent[newest.agent] = (coverage.byAgent[newest.agent] ?? 0) + own.earned;
          coverage.unattributed += file.added - own.earned;
        }
        holders.set(file.path, newest.sessionId);
      }
      files.push({ path: file.path, added: file.added, ...own, verdict, landedAt: until });
    }

    if (commit.known) continue;
    for (const sha of over) {
      for (const holder of new Set(Object.values(opts.credited?.[sha]?.files ?? {}))) {
        if (holder !== null) (replaced[holder] ??= []).push(sha);
      }
    }
    for (const sha of new Set([...over, ...givers])) {
      if (Object.keys(credited[sha]?.files ?? {}).length === 0) delete credited[sha];
    }
    if (holders.size > 0) {
      const { at, abandoned } = commit;
      noteTime(commit.sha, at);
      const leftTo = files.flatMap(({ path, left }) => (left.length > 0 ? [[path, left.map(({ sha }) => sha)]] : []));
      if (leftTo.length > 0) leaving.add(commit.sha);
      credited[commit.sha] = {
        at,
        files: Object.fromEntries(holders),
        ...(leftTo.length > 0 ? { left: Object.fromEntries(leftTo) } : {}),
        ...(abandoned ? { gone: true, ...(commit.renamed === undefined ? {} : { renamed: commit.renamed }) } : {}),
      };
    }
    if (commit.abandoned) continue;
    if (files.length > 0) {
      const { sha, at, toplevel, branch } = commit;
      out.push({ sha, at, toplevel, branch, files });
    }
  }

  return { commits: out, coverage, folders, credited, replaced };
}

/** A file that a session is credited with, and how many lines of it. */
export interface SessionFile {
  path: string;
  added: number;
  /** The commits of other branches that count more of its lines, which are not in `added`. */
  left?: Pick<OldFile, "sha" | "path">[];
}

/** One commit a session's work landed in. Carries the COMMIT-level totals alongside this
 *  session's own share, because the worker needs all three to be exact after de-duplicating
 *  commits across an agent's sessions (types.LineSurvivalCommit explains why). LOCAL ONLY —
 *  the sha and paths never ship; only counts and the SALTED commit id do. */
export interface SessionCommit {
  sha: string;
  at: number;
  /** The COMMIT's total added lines (every file in it) — the coverage denominator. */
  added: number;
  /** The COMMIT's contested lines (files 2+ agents edited) — owned by nobody. */
  contested: number;
  /** THIS session's attributed files in this commit. */
  files: SessionFile[];
  /** See LandedCommit. */
  toplevel: string;
  branch: string | null;
}

/** Everything one session is owed from a walk: the (commit, file) pairs attributed to it,
 *  the added lines they carry, and the newest commit its work landed in — which starts the
 *  maturation clock (ADR-H3: the clock runs from when work LANDED, not from when a chat
 *  ended, and that is precisely what decouples survival from `session.end`). */
export interface SessionAttribution {
  sessionId: string;
  agent: AgentId;
  commits: SessionCommit[];
  /** Sum of every attributed file's added lines — the survival DENOMINATOR. */
  linesAuthored: number;
  /** When the newest of the attributed files landed (epoch ms). The maturation clock starts
   *  here. */
  lastCommitAt: number;
}

/**
 * Group a walk's attributed files by the session that earned them. Contested and
 * unattributed files are dropped from the SESSIONS by design — they belong to nobody — but
 * their lines ride along on each `SessionCommit` (`added` / `contested`) so the surface can
 * render what it could not attribute rather than quietly forgetting it.
 */
export function groupBySession(walk: AttributionWalk): SessionAttribution[] {
  const bySession = new Map<string, SessionAttribution>();

  for (const commit of walk.commits) {
    // Commit-level totals: computed ONCE, identical for every session in this commit, so
    // the worker's union over salted commit ids counts them exactly once.
    let added = 0;
    let contested = 0;
    for (const file of commit.files) {
      added += file.added;
      if (file.verdict.kind === "contested") contested += file.added;
    }

    for (const file of commit.files) {
      if (file.verdict.kind !== "attributed" || file.earned <= 0) continue;
      const { sessionId, agent } = file.verdict;

      let entry = bySession.get(sessionId);
      if (entry === undefined) {
        entry = { sessionId, agent, commits: [], linesAuthored: 0, lastCommitAt: 0 };
        bySession.set(sessionId, entry);
      }
      let sc = entry.commits.find((c) => c.sha === commit.sha);
      if (sc === undefined) {
        const { sha, at, toplevel, branch } = commit;
        sc = { sha, at, added, contested, files: [], toplevel, branch };
        entry.commits.push(sc);
      }
      sc.files.push({
        path: file.path,
        added: file.earned,
        ...(file.left.length > 0 ? { left: file.left } : {}),
      });
      entry.linesAuthored += file.earned;
      entry.lastCommitAt = Math.max(entry.lastCommitAt, file.landedAt);
    }
  }

  return [...bySession.values()];
}
