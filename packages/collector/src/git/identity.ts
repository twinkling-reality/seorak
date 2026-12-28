/**
 * git/identity.ts: the salted ids of repositories.
 *
 * PRIVACY: the absolute path and the origin url are consumed ONLY as ledger anchors
 * and hash input. What leaves this module is the opaque `repoId` hash and the
 * basename-only `repoLabel` — never the absolute path, never the origin url. The one
 * exception is opt-in and narrower than the url: `githubRepositoryOf` returns the
 * GitHub `owner/name` of a literal github.com remote, read only when the owner has
 * turned the default-OFF `githubRepository` capture setting on.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { checkoutAbove } from "../checkout-id.ts";
import { withFileLock } from "../file-lock.ts";
import { isFolder, isMissing } from "../fs-utils.ts";
import { repoIdentityLedgerPath, repoSaltPath } from "../paths.ts";
import {
  emptyRepoIdentityLedger,
  loadRepoIdentityLedger,
  type RepoDiscriminators,
  resolveIdentityPure,
  saveRepoIdentityLedger,
} from "../repo-identity.ts";
import { githubRepositoryFromOrigin } from "../github-repository.ts";
import { readOrCreateSalt } from "../salt.ts";
import { finishSteps, git, type GitSteps, watchSteps } from "./runner.ts";

/** Normalize an origin url before hashing. Only case, a trailing ".git", and a
 *  trailing slash collapse; the scheme does NOT: https://, ssh://, and git@ scp
 *  forms of the same remote hash to three different repoIds, so changing a
 *  remote's transport ROTATES the id and silently splits the project history.
 *  Unifying the forms would rotate every existing repoId, which makes it a
 *  migration decision, not an edit here. */
function normalizeOriginUrl(url: string): string {
  let u = url.trim().toLowerCase();
  if (u.endsWith(".git")) u = u.slice(0, -4);
  if (u.endsWith("/")) u = u.slice(0, -1);
  return u;
}

/**
 * The git ROOT commit, the stable anchor that survives a rename/transfer/transport change
 * and a folder move (the root commit is identical across every clone and every path).
 * null when it cannot be trusted:
 *   - not readable / empty repo (no commits yet): `git()` returns null/"",
 *   - SHALLOW clone: the reachable "root" is the oldest FETCHED commit, not the
 *     true root, so it would differ full-vs-shallow, and no key may rest on a false root.
 * Multi-root repos (merged histories) sort their roots and take the min, so the
 * key is deterministic regardless of git's emit order.
 */
function* rootSteps(
  cwd: string,
  known: string | undefined,
  stop: AbortSignal | undefined,
): GitSteps<string | null> {
  const isShallow = known ?? (yield git(cwd, ["rev-parse", "--is-shallow-repository"], { stop }));
  // Without an answer it can be one. A git before 2.15 does not know the question and repeats it.
  if (!isShallow || isShallow === "true") return null;
  const out = yield git(cwd, ["rev-list", "--max-parents=0", "HEAD"], { stop });
  if (out === null || out.length === 0) return null;
  const roots = out
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-f]{7,40}$/.test(s));
  roots.sort();
  return roots[0] ?? null;
}

/** What git says of the repository at a cwd, the root commit unsalted. */
interface RepoFacts {
  toplevel: string;
  origin: string | null;
  root: string | null;
}

/** What git said of the repository at each folder, in a program that asks once, and the
 *  `.git` it said it of. */
let saidOf: Map<string, { facts: RepoFacts; found: string }> | null = null;

/** Ask git once from now on which repository a folder is of. For a hook program, which names it
 *  in each event and is gone in a moment. The daemon has to see a new origin or root. */
export function askOnceForEachRepo(): void {
  saidOf ??= new Map();
}

/** Which `.git` is the nearest above a folder, and when something was last made or replaced in
 *  it. null where there is none. */
function nearestGit(cwd: string): string | null {
  try {
    for (let folder = realpathSync(cwd); ; folder = dirname(folder)) {
      const path = join(folder, ".git");
      const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
      if (stats !== undefined) return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${path}`;
      if (folder === dirname(folder)) return null;
    }
  } catch {
    return null; // The folder is gone, or cannot be looked into.
  }
}

function topOnDisk(cwd: string): string | null {
  try {
    return checkoutAbove(cwd)?.path ?? null;
  } catch {
    return null;
  }
}

/** Read the git discriminators for a cwd (impure: runs git). null for a non-git cwd, in
 *  which case the caller uses the cwd itself as the path anchor. */
function* factSteps(cwd: string, stop?: AbortSignal): GitSteps<RepoFacts | null> {
  if (saidOf === null) return yield* askForFacts(cwd, stop);
  const found = nearestGit(cwd);
  const said = saidOf.get(cwd);
  if (said !== undefined && said.found === found) return said.facts;
  const { result: facts, isWhole } = yield* watchSteps(askForFacts(cwd, stop));
  // A folder without a repository can get one, and a repository without a root its first commit.
  if (isWhole && found !== null && facts !== null && facts.root !== null) saidOf.set(cwd, { facts, found });
  return facts;
}

function* topSteps(cwd: string, stop: AbortSignal | undefined): GitSteps<string | null> {
  return yield git(cwd, ["rev-parse", "--show-toplevel", "--is-shallow-repository"], { stop });
}

function* askForFacts(cwd: string, stop: AbortSignal | undefined): GitSteps<RepoFacts | null> {
  const { result: found, isWhole } = yield* watchSteps(topSteps(cwd, stop));
  // One line each. The name of a folder can hold a line break, the second answer cannot.
  const [, top = "", shallow] = /^(.*)\n(.*)$/s.exec(found ?? "") ?? [];
  // An id made of a subfolder, because git was silent, would be that of another repository.
  const toplevel = isWhole ? top.trim() : topOnDisk(cwd);
  if (!toplevel) return null;
  const originRaw = yield git(cwd, ["config", "--get", "remote.origin.url"], { stop });
  const origin = originRaw !== null && originRaw.length > 0 ? normalizeOriginUrl(originRaw) : null;
  return { toplevel, origin, root: yield* rootSteps(cwd, shallow, stop) };
}

/** The raw SHA of the root is salted here (same recipe as repoId) and NEVER persisted or
 *  emitted raw: only the salted key lives in the local ledger. */
function saltFacts(facts: RepoFacts | null, salt: string): RepoDiscriminators {
  if (facts === null) return { isRepo: false, toplevel: null, origin: null, rootKey: null };
  const { toplevel, origin, root } = facts;
  const rootKey =
    root === null
      ? null
      : createHash("sha256").update(salt).update("\0").update("root:").update(root).digest("hex");
  return { isRepo: true, toplevel, origin, rootKey };
}

function readDiscriminators(cwd: string, salt: string): RepoDiscriminators {
  return saltFacts(finishSteps(factSteps(cwd)), salt);
}

/** Resolve discriminators against the sticky ledger, persist any newly-learned
 *  anchor, and (when debugging) surface a degraded read rather than let it pass
 *  silently. The ledger is what makes the id survive rename/move/transient-failure
 *  instead of fragmenting. */
function resolveViaLedger(
  disc: RepoDiscriminators,
  cwd: string,
  salt: string,
): { repoId: string; repoLabel: string } {
  const look = () => {
    const { ledger, persistable } = loadRepoIdentityLedger();
    return { ...resolveIdentityPure(disc, cwd, salt, ledger, Date.now()), persistable };
  };
  let res = look();
  // `persistable` is false only when an UNUSABLE ledger is still in place, and
  // writing over it would destroy the sole record of the old ids.
  if (res.persistable && res.changed) {
    // Look again while no other process can write: what one has just learned is kept, and
    // this id is the one the ledger gives the next process. When no turn comes, or the
    // ledger cannot be read any more, the first look stands and the next start saves.
    const again = withFileLock(repoIdentityLedgerPath(), () => {
      const now = look();
      if (now.persistable && now.changed) saveRepoIdentityLedger(now.ledger);
      return now;
    });
    if (again?.persistable) res = again;
  }
  if (res.degraded && process.env.SEORAK_DEBUG === "1") {
    // NOT-SILENT guard: a git repo whose stable root key was unreadable (iCloud
    // eviction / shallow clone) resolved via a weaker anchor. The ledger prevents
    // the old silent origin→path downgrade; this just makes the degraded read
    // visible when debugging. Gated so normal shallow/empty repos stay quiet.
    console.warn(
      `[seorak] repo-identity: root key unreadable for ${disc.toplevel ?? cwd}; resolved via ledger/legacy anchor`,
    );
  }
  return { repoId: res.repoId, repoLabel: res.repoLabel };
}

/**
 * repoIdentity(cwd) — { repoId, repoLabel } or null when cwd is not a git repo.
 *
 * The id is anchored to the salted git ROOT-COMMIT key via a per-machine ledger
 * (repo-identity.ts), so it stays STABLE across a GitHub rename/transfer, an
 * https↔ssh change, a folder move, or a transient unreadable `.git/config` — the
 * fragmentation the origin-else-path seed used to cause. On a repo's FIRST sighting
 * the id is minted from the LEGACY seed (origin else toplevel), byte-identical to
 * the pre-fix behavior, so upgrading rotates no existing id.
 *
 * The absolute path / origin url are consumed ONLY as ledger anchors + hash input
 * and are NEVER returned or emitted. repoLabel is the last path segment only.
 */
export function repoIdentity(cwd: string): { repoId: string; repoLabel: string } | null {
  const located = finishSteps(locateRepo(cwd));
  return located === null ? null : { repoId: located.repoId, repoLabel: located.repoLabel };
}

/** A repository and where it is. The path is LOCAL ONLY, used as a git cwd, never emitted. */
export interface LocatedRepo {
  repoId: string;
  repoLabel: string;
  toplevel: string;
}

/**
 * `repoIdentity` with the top of the work tree, and with `stop` awaited. The salt and the
 * ledger are read when git has said all, because either can change while it is waited for.
 * Null once `stop` is aborted: an id made from the answers that came before it would rest on
 * a weaker anchor, and stay in the ledger.
 */
export function* locateRepo(cwd: string, stop?: AbortSignal): GitSteps<LocatedRepo | null> {
  const facts = yield* factSteps(cwd, stop);
  if (stop?.aborted) return null;
  const salt = readOrCreateSalt();
  if (facts === null) return null;
  return { ...resolveViaLedger(saltFacts(facts, salt), cwd, salt), toplevel: facts.toplevel };
}

/**
 * `repoIdentity` for a command that only reads. Where there is no state folder nothing is
 * recorded, so asking must not make one: after a purge it would be back. The id is then
 * one of this call's own, which matches nothing.
 */
export function repoIdentityForReading(cwd: string): { repoId: string; repoLabel: string } | null {
  if (!isMissing(dirname(repoSaltPath()))) return repoIdentity(cwd);
  const salt = randomBytes(32).toString("hex");
  const disc = readDiscriminators(cwd, salt);
  return disc.isRepo ? identityWithoutState(disc, cwd, salt) : null;
}

function identityWithoutState(
  disc: RepoDiscriminators,
  cwd: string,
  salt: string,
): { repoId: string; repoLabel: string } {
  const { repoId, repoLabel } = resolveIdentityPure(disc, cwd, salt, emptyRepoIdentityLedger(), Date.now());
  return { repoId, repoLabel };
}

/**
 * The identity a run started in `cwd` is recorded under, for a command that only asks
 * about it. A repository resolves as in `repoIdentity`. A folder outside any repository
 * resolves as in `repoIdentityOrCwd`, but asking about it adds nothing to the ledger, and
 * a link to it is followed, as a process started behind the link sees its own cwd.
 * Without a state folder it makes none (`repoIdentityForReading`).
 *
 * It also names the repository's other folders on this machine (`OtherCheckouts`). A
 * checkout with the same folder name cannot be told apart, so it is left out.
 */
export function lookUpRepoIdentity(
  cwd: string,
): { repoId: string; repoLabel: string } & OtherCheckouts {
  if (isMissing(dirname(repoSaltPath()))) {
    const salt = randomBytes(32).toString("hex");
    const identity = identityWithoutState(readDiscriminators(cwd, salt), cwd, salt);
    return { ...identity, standing: [], removed: [], formerNames: [] };
  }
  const salt = readOrCreateSalt();
  const disc = readDiscriminators(cwd, salt);
  if (disc.isRepo) {
    const identity = resolveViaLedger(disc, cwd, salt);
    return { ...identity, ...otherCheckoutsOf(identity, disc.toplevel ?? cwd) };
  }
  let folder = resolve(cwd);
  try {
    folder = realpathSync(folder);
  } catch {
    // No such folder: it has no recorded run either.
  }
  const { ledger } = loadRepoIdentityLedger();
  const { repoId, repoLabel } = resolveIdentityPure(disc, folder, salt, ledger, Date.now());
  // A checkout that git cannot read right now is still one of several.
  return { repoId, repoLabel, ...otherCheckoutsOf({ repoId, repoLabel }, folder) };
}

/**
 * The labels of the folders a repository was seen in besides this one. A path that is
 * still there is another worktree or clone. One that is gone was removed, or was this
 * folder's name before a rename, and nothing on record tells which. The ledger keeps
 * paths in the order it saw them, so a rename explains a path that came before this one;
 * a linked worktree counts as never renamed.
 */
interface OtherCheckouts {
  standing: string[];
  removed: string[];
  formerNames: string[];
}

function otherCheckoutsOf(
  { repoId, repoLabel }: { repoId: string; repoLabel: string },
  toplevel: string,
): OtherCheckouts {
  const { ledger } = loadRepoIdentityLedger();
  const paths = ledger.entries.find((entry) => entry.repoId === repoId)?.toplevels ?? [];
  const here = paths.indexOf(toplevel);
  const linked = isLinkedWorktree(toplevel);
  const found: OtherCheckouts = { standing: [], removed: [], formerNames: [] };
  for (const [index, path] of paths.entries()) {
    const label = basename(path);
    if (index === here || label === repoLabel) continue;
    if (existsSync(join(path, ".git"))) found.standing.push(label);
    else if (linked || index > here) found.removed.push(label);
    else found.formerNames.push(label);
  }
  return found;
}

function isLinkedWorktree(toplevel: string): boolean {
  try {
    // A submodule's `.git` is such a file too, but only a worktree shares its git directory.
    const gitDir = readFileSync(join(toplevel, ".git"), "utf8").replace(/^gitdir: /, "").trim();
    return existsSync(resolve(toplevel, gitDir, "commondir"));
  } catch {
    return false; // Its own git directory, no checkout there, or none that can be opened.
  }
}

/**
 * githubRepositoryOf(cwd): the GitHub `owner/name` of the repository at cwd, or
 * null. The caller checks the owner's opt-in first, so git runs for this only when
 * it is on. The origin url never leaves this function; only the strict owner/name
 * does, and only for a literal github.com remote (github-repository.ts).
 */
export function githubRepositoryOf(cwd: string): string | null {
  return finishSteps(githubRepositorySteps(cwd));
}

/** `githubRepositoryOf` as steps, awaited with `stop`. */
export function* githubRepositorySteps(cwd: string, stop?: AbortSignal): GitSteps<string | null> {
  const origin = yield git(cwd, ["config", "--get", "remote.origin.url"], { stop });
  return origin === null || origin.length === 0 ? null : githubRepositoryFromOrigin(origin);
}

/**
 * repoIdentityOrCwd(cwd) — ALWAYS resolves to { repoId, repoLabel } so a
 * session.start can identify its repo without ever emitting the absolute path.
 *
 * - In a git repo: identical to `repoIdentity` (ledger-anchored, root-key stable).
 * - In a NON-git cwd: the cwd is the path anchor; the id is minted from it (salted)
 *   and made sticky in the ledger so repeated access from the same cwd is stable.
 *
 * The absolute cwd / origin url are consumed ONLY as anchors + hash input; only the
 * opaque repoId and the basename-only repoLabel ever leave the machine. Never
 * returns null — the absolute path stays LOCAL but the event always carries both.
 */
export function repoIdentityOrCwd(cwd: string): { repoId: string; repoLabel: string } {
  const { repoId, repoLabel } = finishSteps(locateFolder(cwd))!;
  return { repoId, repoLabel };
}

/** `repoIdentityOrCwd` with the top of the work tree, null in a folder without one. With `stop`
 *  it is awaited, and null once that is aborted, as for `locateRepo`. Also null when git was
 *  silent and `mayWait` says that the caller asks again later: silence does not say that there
 *  is no repository, and what the ledger is told stays there. Where the folder is gone git
 *  cannot be started, and nobody has to wait for it. */
export function* locateFolder(
  cwd: string,
  stop?: AbortSignal,
  mayWait: () => boolean = () => false,
): GitSteps<{ repoId: string; repoLabel: string; toplevel: string | null } | null> {
  const { result: facts, isWhole } = yield* watchSteps(factSteps(cwd, stop));
  if (stop?.aborted || (!isWhole && isFolder(cwd) && mayWait())) return null;
  const salt = readOrCreateSalt();
  const toplevel = facts?.toplevel ?? null;
  return { ...resolveViaLedger(saltFacts(facts, salt), cwd, salt), toplevel };
}
